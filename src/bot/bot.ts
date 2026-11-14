import { Bot, Context, Fragment, Logger, Universal } from 'koishi';
import { BidiList, Direction, Order, SendOptions } from '@satorijs/protocol';
import { Buffer } from 'node:buffer';
import {
  Config,
  DEFAULT_API_ENDPOINT,
  DEFAULT_EXTERNAL_MEDIA_PROXY_BASE_URL,
  DEFAULT_WEB_API_ENDPOINT,
} from '../config';
import { YunhuMessageEncoder } from './message';
import { fragmentToPayload } from './message';
import { Internal } from './internal';
import { BotHttp } from './http';
import { getMediaProxyUrl } from '../utils/media-proxy';
import { disposeForwardAuthorCache } from './forward-author';
import type { GroupMemberInfo } from '../utils/types';

export class YunhuBot extends Bot<Context, Config>
{
  static inject = ['server'];
  static MessageEncoder = YunhuMessageEncoder;
  public internal: Internal;
  public http: BotHttp;
  private Encoder: YunhuMessageEncoder;
  private isDisposing = false;

  constructor(public ctx: Context, config: Config, logger?: Logger)
  {
    super(ctx, config, 'yunhu');
    if (logger)
    {
      this.logger = logger;
    }
    this.platform = 'yunhu';
    this.selfId = ''; // 初始为空，稍后通过API获取

    // 创建Bot HTTP实例
    const endpoint = this.config.endpoint || DEFAULT_API_ENDPOINT;
    this.http = new BotHttp(this, endpoint, DEFAULT_WEB_API_ENDPOINT);

    // 初始化内部接口
    this.internal = new Internal(config.token, endpoint, this);
    this.Encoder = new YunhuMessageEncoder(this, config.token);
  }

  // 查询普通用户；当前机器人自身使用官方机器人信息接口
  async getUser(userId: string): Promise<Universal.User>
  {
    return this.internal.getUser(userId);
  }

  async getGuildMember(guildId: string, userId: string): Promise<Universal.GuildMember>
  {
    return this.internal.getGuildMember(guildId, userId);
  }

  // 平台未提供好友列表接口，返回空列表避免调用报错
  async getFriendList(next?: string): Promise<Universal.List<Universal.Friend>>
  {
    return { data: [] };
  }

  // 标准群组列表接口保持空实现，机器人所在群通过 internal.getBotGroups() 获取
  async getGuildList(next?: string): Promise<Universal.List<Universal.Guild>>
  {
    return { data: [] };
  }

  // 使用官方群成员接口实现 Koishi 标准分页
  async getGuildMemberList(guildId: string, next?: string): Promise<Universal.List<Universal.GuildMember>>
  {
    const page = this.parsePageToken(next);
    const response = await this.internal.getGuildMembers(guildId, page, 100);
    if (response.code !== 1)
    {
      throw new Error(`获取群成员列表失败: ${response.msg}`);
    }

    const { list, total, page: currentPage, size } = response.data;
    return {
      data: list.map(member => this.toUniversalGuildMember(member)),
      next: currentPage * size < total ? String(currentPage + 1) : undefined,
    };
  }

  async getGuild(guildId: string): Promise<Universal.Guild>
  {
    return this.internal.getGuild(guildId);
  }

  async getChannel(channelId: string, guildId?: string)
  {
    return this.internal.getChannel(channelId, guildId);
  }

  // 平台未提供频道列表接口，返回空列表避免调用报错
  async getChannelList(guildId: string, next?: string): Promise<Universal.List<Universal.Channel>>
  {
    return { data: [] };
  }

  buildExternalMediaUrl(mediaUrl: string): string
  {
    // 测试云湖客户端直接渲染原始 URL 时，取消下一行注释以跳过反代。
    // return mediaUrl;

    const baseUrl = this.config.externalMediaProxyBaseUrl?.trim() || DEFAULT_EXTERNAL_MEDIA_PROXY_BASE_URL;
    const url = new URL(baseUrl);
    url.searchParams.set('url', mediaUrl);
    return url.toString();
  }

  async deleteMessage(channelId: string, messageId: string)
  {
    return this.internal.deleteMessage(channelId, messageId);
  }

  async getMessage(channelId: string, messageId: string)
  {
    return this.internal.getMessage(channelId, messageId);
  }

  // 使用平台消息接口封装 Satori 标准消息列表
  async getMessageList(channelId: string, next?: string, direction: Direction = 'before', limit?: number, order?: Order): Promise<BidiList<Universal.Message>>
  {
    const count = Math.max(1, limit ?? 10);
    let before = 0;
    let after = 0;

    if (direction === 'after')
    {
      after = count;
    } else if (direction === 'around')
    {
      before = Math.ceil(count / 2);
      after = Math.floor(count / 2);
    } else
    {
      before = count;
    }

    const response = await this.internal.getMessageList(channelId, next || '', { before, after });
    if (response.code !== 1)
    {
      this.loggerError('获取消息列表失败:', response.msg);
      throw new Error(`获取消息列表失败: ${response.msg}`);
    }

    const messages = await Promise.all((response.data?.list || []).map(item => this.internal.toUniversalMessage(item)));
    if (order === 'asc')
    {
      messages.reverse();
    }
    return { data: messages };
  }

  // 使用平台上传器实现 Satori 标准上传接口
  async createUpload(...uploads: Universal.Upload[]): Promise<string[]>
  {
    const urls: string[] = [];
    for (const upload of uploads)
    {
      const mime = upload.type || 'application/octet-stream';
      const dataUrl = `data:${mime};base64,${Buffer.from(upload.data).toString('base64')}`;

      if (mime.startsWith('image/'))
      {
        urls.push(await this.internal.uploadImage(dataUrl));
      } else if (mime.startsWith('video/'))
      {
        urls.push(await this.internal.uploadVideo(dataUrl));
      } else if (mime.startsWith('audio/'))
      {
        urls.push(await this.internal.uploadAudio(dataUrl));
      } else
      {
        urls.push(await this.internal.uploadFile(dataUrl));
      }
    }
    return urls;
  }

  async sendMessage(channelId: string, content: Fragment, guildId?: string, options?: SendOptions): Promise<string[]>
  {
    const session = options?.session;
    const resolvedChannelId = channelId
      || session?.channelId
      || session?.event?.channel?.id
      || (session?.guildId ? `group:${session.guildId}` : undefined)
      || (session?.userId ? `private:${session.userId}` : undefined);

    if (!resolvedChannelId)
    {
      this.loggerError('发送消息失败：无法确定频道 ID', session?.event);
      return [];
    }

    const encoder = new YunhuMessageEncoder(this, resolvedChannelId, guildId, options);
    await encoder.send(content);
    const messageId = encoder.getMessageId();
    if (messageId)
    {
      return [messageId];
    } else
    {
      return [];
    }
  }

  async sendPrivateMessage(userId: string, content: Fragment, guildId?: string, options?: SendOptions): Promise<string[]>
  {
    return this.sendMessage(`private:${userId}`, content);
  }

  async editMessage(channelId: string, messageId: string, content: Fragment): Promise<void>
  {
    if (!content)
    {
      this.loggerError('editMessage 调用失败，content不能为空');
      return;
    }

    const [type, id] = channelId.split(':');
    const recvType = type === 'private' ? 'user' : type;
    const recvId = id;

    const messagePayload = await fragmentToPayload(this, content);

    if (!messagePayload)
    {
      this.loggerError('editMessage失败: 解析后的消息内容为空，无法发送');
      return;
    }
    const payload = {
      msgId: messageId,
      recvId,
      recvType,
      contentType: messagePayload.contentType,
      content: messagePayload.content,
    };

    this.logInfo(`editMessage payload: ${JSON.stringify(payload, null, 2)}`);
    await this.internal.editMessage(payload);
  }

  // 禁言群成员
  async muteGuildMember(guildId: string, userId: string, duration: number, reason?: string): Promise<void>
  {
    await this.internal.muteGuildMember(guildId, userId, duration);
  }

  // 踢出群成员
  async kickGuildMember(guildId: string, userId: string, permanent?: boolean): Promise<void>
  {
    await this.internal.kickGuildMember(guildId, userId);
  }

  // 设置群组成员角色
  async setGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void>
  {
    await this.internal.setGuildMemberRole(guildId, userId, roleId);
  }

  // 取消群组成员角色
  async unsetGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void>
  {
    await this.internal.unsetGuildMemberRole(guildId, userId, roleId);
  }

  // 获取群组角色列表
  async getGuildRoleList(guildId: string, next?: string): Promise<Universal.List<Universal.GuildRole>>
  {
    return this.internal.getGuildRoleList(guildId, next);
  }

  // 创建群组角色
  async createGuildRole(guildId: string, data: Partial<Universal.GuildRole>): Promise<Universal.GuildRole>
  {
    return this.internal.createGuildRole(guildId, data);
  }

  // 修改群组角色
  async updateGuildRole(guildId: string, roleId: string, data: Partial<Universal.GuildRole>): Promise<void>
  {
    await this.internal.updateGuildRole(guildId, roleId, data);
  }

  // 删除群组角色
  async deleteGuildRole(guildId: string, roleId: string): Promise<void>
  {
    await this.internal.deleteGuildRole(guildId, roleId);
  }

  logInfo(...args: Parameters<Logger['info']>)
  {
    if (this.config.loggerinfo)
    {
      this.logger.info(...args);
    }
  }

  loggerInfo(...args: Parameters<Logger['info']>)
  {
    this.logger.info(...args);
  }

  loggerError(...args: Parameters<Logger['error']>)
  {
    this.logger.error(...args);
  }

  loggerWarn(...args: Parameters<Logger['warn']>)
  {
    this.logger.warn(...args);
  }

  // 将云湖成员信息转换为 Koishi 标准成员对象
  private toUniversalGuildMember(member: GroupMemberInfo): Universal.GuildMember
  {
    const displayName = member.groupNickname || member.nickname;
    const avatar = getMediaProxyUrl(member.avatarUrl, 'image', this);
    const roleLabels = {
      owner: '群主',
      admin: '管理员',
      member: '成员',
    } as const;

    return {
      user: {
        id: member.userId,
        name: displayName,
        avatar,
        isBot: false,
      },
      name: displayName,
      nick: member.groupNickname || undefined,
      avatar,
      roles: [{
        id: member.userLevel,
        name: roleLabels[member.userLevel],
      }],
    };
  }

  // 将分页令牌按页码解析，避免把非法值直接传给平台接口
  private parsePageToken(next?: string): number
  {
    if (!next)
    {
      return 1;
    }

    const page = Number(next);
    if (!Number.isInteger(page) || page < 1)
    {
      throw new Error(`无效的群成员分页令牌: ${next}`);
    }
    return page;
  }

  setDisposing(disposing: boolean)
  {
    this.isDisposing = disposing;
  }

  // 启动机器人
  async start()
  {
    try
    {
      // 官方接口直接返回当前 Token 对应的机器人信息
      const botInfo = await this.internal.getBotInfo();
      if (botInfo.code !== 1)
      {
        throw new Error(`获取机器人信息失败: ${botInfo.msg}`);
      }

      this.selfId = botInfo.data.botId;
      this.user.name = botInfo.data.nickname;
      this.user.avatar = getMediaProxyUrl(botInfo.data.avatarUrl, 'image', this);

      await super.start();
      this.online();
    } catch (error)
    {
      this.loggerError('Failed to get bot info:', error);
      this.offline();
    }
  }

  // 停止机器人
  async stop()
  {
    // 释放合并转发作者缓存
    disposeForwardAuthorCache(this);
    await super.stop();
  }
}
