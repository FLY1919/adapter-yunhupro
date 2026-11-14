import { Dict, Universal, sleep } from 'koishi';

import { Readable } from 'node:stream';

import { FormatType, clearMsg } from '../utils/utils';
import { getMediaProxyUrl } from '../utils/media-proxy';
import * as Types from '../utils/types';
import { YunhuBot } from './bot';

import { ImageUploader } from '../uploader/ImageUploader';
import { VideoUploader } from '../uploader/VideoUploader';
import { FileUploader } from '../uploader/FileUploader';
import { AudioUploader } from '../uploader/AudioUploader';

export class Internal
{
  private imageUploader: ImageUploader;
  private videoUploader: VideoUploader;
  private fileUploader: FileUploader;
  private audioUploader: AudioUploader;
  private bot: YunhuBot;

  constructor(
    private token: string,
    private apiendpoint: string,
    bot: YunhuBot
  )
  {
    this.bot = bot;
    this.imageUploader = new ImageUploader(token, apiendpoint, bot);
    this.videoUploader = new VideoUploader(token, apiendpoint, bot);
    this.fileUploader = new FileUploader(token, apiendpoint, bot);
    this.audioUploader = new AudioUploader(token, apiendpoint, bot);
  }

  async sendMessage(payload: Dict): Promise<Types.YunhuResponse>
  {
    return this.bot.http.post(`/bot/send?token=${this.token}`, payload);
  }

  // 发送流式消息
  async sendStreamMessage(payload: Dict): Promise<Types.YunhuResponse>
  {
    const { recvId, recvType, contentType, content } = payload;
    const textContent = content.text;

    const url = new URL(`${this.apiendpoint}/bot/send-stream`);
    url.searchParams.set('token', this.token);
    url.searchParams.set('recvId', recvId);
    url.searchParams.set('recvType', recvType);
    url.searchParams.set('contentType', contentType);

    const body = new Readable({ read() { } });

    // 使用异步 IIFE 来处理逐字推送和延迟
    (async () =>
    {
      const totalDuration = (this.bot.config.streamDuration || 3) * 1000;
      const textLength = textContent.length;

      if (textLength === 0)
      {
        body.push(null);
        return;
      }

      const delay = totalDuration / textLength;
      for (const char of textContent)
      {
        body.push(char, 'utf-8');
        await sleep(delay);
      }
      // null 表示流结束
      body.push(null);
    })();

    try
    {
      const response = await fetch(url.toString(), {  //  此处不适用 ctx.http
        method: 'POST',
        headers: {
          'Content-Type': contentType === 'markdown' ? 'text/markdown' : 'text/plain',
        },
        body: Readable.toWeb(body) as BodyInit,
        // @ts-ignore
        duplex: 'half',
      });

      if (!response.ok)
      {
        const errorText = await response.text();
        this.bot.loggerError(`流式消息发送失败，状态码: ${response.status}: ${errorText}`);
        return { code: -response.status, msg: `HTTP Error: ${errorText}`, data: null };
      }

      return await response.json() as Types.YunhuResponse;

    } catch (error)
    {
      this.bot.loggerError('流式消息发送时发生异常:', error);
      return { code: -1, msg: error.message, data: null };
    }
  }

  async editMessage(payload: Dict): Promise<Types.YunhuResponse>
  {
    if (!payload || !payload.content || Object.keys(payload.content).length === 0)
    {
      this.bot.loggerError('editMessage 接口调用失败，content 内容不能为空', payload);
      throw new Error('editMessage: content 内容不能为空');
    }

    return this.bot.http.post(`/bot/edit?token=${this.token}`, payload);
  }

  // 获取图片的URL和key
  async uploadImageKey(image: string | Buffer | any): Promise<{ url: string; key: string; }>
  {
    return this.imageUploader.uploadGetKey(image);
  }

  // 获取视频的URL和key
  async uploadVideoKey(video: string | Buffer | any): Promise<{ url: string; key: string; }>
  {
    return this.videoUploader.uploadGetKey(video);
  }

  // 获取音频的URL和key
  async uploadAudioKey(audio: string | Buffer | any): Promise<{ url: string; key: string; }>
  {
    return this.audioUploader.uploadGetKey(audio);
  }

  // 获取文件的URL和key
  async uploadFileKey(file: string | Buffer | any, fileName?: string): Promise<{ url: string; key: string; fileName: string; }>
  {
    return this.fileUploader.uploadGetKey(file, fileName);
  }

  // 上传图片，仅返回URL
  async uploadImage(image: string | Buffer | any): Promise<string>
  {
    return this.imageUploader.upload(image);
  }

  // 上传视频，仅返回URL
  async uploadVideo(video: string | Buffer | any): Promise<string>
  {
    return this.videoUploader.upload(video);
  }

  // 上传音频，仅返回URL
  async uploadAudio(audio: string | Buffer | any): Promise<string>
  {
    return this.audioUploader.upload(audio);
  }

  // 上传文件，仅返回URL
  async uploadFile(fileData: string | Buffer | any, fileName?: string): Promise<string>
  {
    return this.fileUploader.upload(fileData, fileName);
  }

  async deleteMessage(chatId: string, msgId: string | string[])
  {
    const [type, id] = chatId.split(':');
    const chatType = type === 'private' ? 'user' : type;

    if (Array.isArray(msgId))
    {
      const promises = msgId.map(messageId =>
      {
        const payload = { msgId: messageId, chatId: id, chatType };
        this.bot.logInfo(`批量撤回消息: ${JSON.stringify(payload)}`);
        return this.bot.http.post(`/bot/recall?token=${this.token}`, payload);
      });
      return Promise.all(promises);
    } else
    {
      const payload = { msgId, chatId: id, chatType };
      this.bot.logInfo(`撤回消息: ${JSON.stringify(payload)}`);
      return this.bot.http.post(`/bot/recall?token=${this.token}`, payload);
    }
  }

  async _getGuild(guildId: string): Promise<Types.GroupInfo>
  {
    return this.bot.http.get('/group/info', {
      params: { token: this.token, groupId: guildId },
    });
  }

  async getGuild(guildId: string): Promise<Universal.Guild>
  {
    try
    {
      const payload = await this._getGuild(guildId);
      if (payload.code !== 1)
      {
        throw new Error(`获取群组信息失败: ${payload.msg}`);
      }

      const group = payload.data;
      return {
        id: group.groupId,
        name: group.name,
        avatar: getMediaProxyUrl(group.avatarUrl, 'image', this.bot)
      };
    } catch (error)
    {
      this.bot.loggerError('获取群组信息失败:', error);
      throw error;
    }
  }

  async _getUser(userId: string): Promise<Types.UserInfoResponse>
  {
    return this.bot.http.getWeb('/user/homepage', { params: { userId } });
  }

  // 当前机器人直接使用官方接口，普通用户继续使用网页用户查询接口
  async getUser(userId: string): Promise<Universal.User>
  {
    if (!userId)
    {
      throw new Error('用户 ID 不能为空');
    }

    if (userId === this.bot.selfId)
    {
      const botPayload = await this.getBotInfo();
      if (botPayload.code !== 1)
      {
        throw new Error(`获取机器人信息失败: ${botPayload.msg}`);
      }

      return {
        id: botPayload.data.botId,
        name: botPayload.data.nickname,
        avatar: getMediaProxyUrl(botPayload.data.avatarUrl, 'image', this.bot),
        isBot: true
      };
    }

    try
    {
      const userPayload = await this._getUser(userId);
      if (userPayload.code !== 1 || !userPayload.data?.user?.userId)
      {
        throw new Error(`获取用户信息失败: ${userPayload.msg}`);
      }

      return {
        id: userPayload.data.user.userId,
        name: userPayload.data.user.nickname,
        avatar: getMediaProxyUrl(userPayload.data.user.avatarUrl, 'image', this.bot),
        isBot: false
      };
    } catch (error)
    {
      this.bot.loggerError(`获取用户信息失败 (ID: ${userId}):`, error);
      throw error;
    }
  }

  async getGuildMember(guildId: string, userId: string): Promise<Universal.GuildMember>
  {
    try
    {
      const user = await this.getUser(userId);
      return {
        ...user,
      };
    } catch (error)
    {
      this.bot.loggerError('获取群成员信息失败:', error);
      throw error;
    }
  }

  // 获取当前 Token 对应的机器人信息
  async getBotInfo(): Promise<Types.BotInfoResponse>
  {
    return this.bot.http.get('/bot/info', {
      params: { token: this.token },
    });
  }

  // 平台特殊能力：获取当前机器人所在的群列表
  async getBotGroups(page = 1, size = 20): Promise<Universal.List<Universal.Guild>>
  {
    const response = await this.bot.http.get<Types.BotGroupsResponse>('/bot/groups', {
      params: { token: this.token, page, size },
    });
    if (response.code !== 1)
    {
      throw new Error(`获取机器人所在群列表失败: ${response.msg}`);
    }

    const { list, total, page: currentPage, size: currentSize } = response.data;
    return {
      data: list.map(group => ({
        id: group.groupId,
        name: group.name,
        avatar: getMediaProxyUrl(group.avatarUrl, 'image', this.bot),
      })),
      next: currentPage * currentSize < total ? String(currentPage + 1) : undefined,
    };
  }

  // 获取群成员原始响应，分页令牌由 Bot 层转换为页码
  async getGuildMembers(guildId: string, page = 1, size = 100): Promise<Types.GroupMembersResponse>
  {
    return this.bot.http.get('/group/members', {
      params: { token: this.token, groupId: guildId, page, size },
    });
  }

  async getMessageList(channelId: string, messageId: string, options: { before?: number; after?: number; } = {}): Promise<Types.ApiResponse>
  {
    const [type, id] = channelId.split(':');
    const chatType = type === 'private' ? 'user' : type;
    const { before, after } = options;
    this.bot.logInfo(`获取消息列表，channelId: ${channelId}`);
    const url = `/bot/messages?token=${this.token}&chat-id=${id}&chat-type=${chatType}&message-id=${messageId}&before=${before ?? 1}&after=${after ?? 1}`;
    return this.bot.http.get(url);
  }

  async _getMessage(channelId: string, messageId: string): Promise<Types.ApiResponse>
  {
    const response = await this.getMessageList(channelId, messageId);
    this.bot.logInfo(`获取历史消息记录 `, JSON.stringify(response));
    if (response.code === 1 && response.data?.list)
    {
      response.data.list = response.data.list.filter(item => item.msgId === messageId);
    }
    return response;
  }

  async toUniversalMessage(msg: Types.Message): Promise<Universal.Message>
  {
    const sender: Types.Sender = {
      senderId: msg.senderId,
      senderNickname: msg.senderNickname,
      senderAvatarUrl: void 0,
      senderType: msg.senderType as 'user',
      senderUserLevel: 'unknown',
    };
    const content = await clearMsg(this.bot, msg, sender);
    return {
      id: msg.msgId,
      content,
      user: {
        id: msg.senderId,
        name: msg.senderNickname,
      },
      timestamp: msg.sendTime,
    };
  }

  async getMessage(channelId: string, messageId: string): Promise<Universal.Message>
  {
    const res = await this._getMessage(channelId, messageId);
    if (res.code === 1 && res.data.list.length > 0)
    {
      const msg = res.data.list[0];
      const sender: Types.Sender = {
        senderId: msg.senderId,
        senderNickname: msg.senderNickname,
        senderAvatarUrl: void 0, // 这里没有提供头像URL，可能需要额外的API调用来获取
        //  下面两个属性无实际作用，仅用于内部处理。
        senderType: msg.senderType as 'user',
        senderUserLevel: 'unknown',
      };
      const content = await clearMsg(this.bot, msg, sender);
      return {
        id: msg.msgId,
        content: content,
        user: {
          id: msg.senderId,
          name: msg.senderNickname,
        },
        timestamp: msg.sendTime,
      };
    }
  }

  async setBoard(
    chatId: string,
    contentType: FormatType,
    content: string,
    options: { memberId?: string; expireTime?: number; } = {}
  )
  {
    const chatType = chatId.split(':')[1];
    const Id = chatId.split(':')[0];
    const payload = {
      Id,
      chatType,
      contentType,
      content,
      ...options
    };

    return this.bot.http.post(`/bot/board?token=${this.token}`, payload);
  }


  /**
   * 设置全局公告
   * @param contentType 公告内容类型
   * @param content 公告内容
   * @param options 可选参数，包括过期时间等
   */
  async setAllBoard(
    // chatId: string, //文档内没该字段
    contentType: FormatType,
    content: string,
    options: { expireTime?: number; } = {}
  )
  {
    /*
    const chatType = chatId.split(':')[1];
    const Id = chatId.split(':')[0];
    */
    const payload = {
      //Id,
      //chatType,
      contentType,
      content,
      ...options
    };
    return this.bot.http.post(`/bot/board-all?token=${this.token}`, payload);
  }

  async getChannel(channelId: string, guildId?: string): Promise<Universal.Channel>
  {
    try
    {
      const [id, type] = channelId.split(':');
      if (type === 'group')
      {
        const guild = await this.getGuild(guildId || id);
        return {
          id: channelId,
          name: guild.name,
          type: 0 // 文本频道
        };
      }
    } catch (error)
    {
      this.bot.loggerError('获取频道信息失败:', error);
      throw error;
    }
  }

  async dismissBoard(chatId: string, chatType: 'user' | 'group', memberId?: string): Promise<Types.YunhuResponse>
  {
    const payload: any = {
      chatId,
      chatType,
    };
    if (memberId && chatType === 'group')
    {
      payload.memberId = memberId;
    }
    return this.bot.http.post('/bot/board-dismiss', payload, {
      params: { token: this.token },
    });
  }

  async dismissAllBoard(): Promise<Types.YunhuResponse>
  {
    return this.bot.http.post('/bot/board-all-dismiss', {}, {
      params: { token: this.token },
    });
  }

  /**
   * 禁言群成员
   * @param guildId 群组ID
   * @param userId 用户ID
   * @param duration 禁言时长（毫秒），0表示解除禁言
   */
  async muteGuildMember(guildId: string, userId: string, duration: number): Promise<void>
  {
    // 云湖禁言接口只支持固定档位，这里将传入时长归一化到对应的档位
    const numericDuration = Number(duration);
    // Koishi 传入的是毫秒，云湖 gag 字段要求的是秒；负数统一按永久禁言处理
    const durationSeconds = numericDuration < 0 ? -1 : Math.ceil(numericDuration / 1000);
    const gagDuration = this.normalizeGagDuration(durationSeconds);
    if (gagDuration !== durationSeconds)
    {
      this.bot.logInfo(`禁言时长 ${numericDuration} 毫秒已归一化为云湖支持的档位: ${gagDuration} 秒`);
    }

    const payload = {
      groupId: guildId,
      userId: userId,
      gag: gagDuration
    };

    const response = await this.bot.http.post(`/group/gag-member?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`禁言失败: ${response.msg}`);
    }
  }

  /**
   * 将禁言时长转换为云湖接口支持的固定档位
   * @param duration 原始禁言时长（秒）
   */
  private normalizeGagDuration(duration: number): number
  {
    // 0 表示解除禁言，需要原样保留
    if (duration === 0)
    {
      return 0;
    }

    // 负数按永久禁言处理，云湖接口只接受 -1
    if (duration < 0)
    {
      return -1;
    }

    // 小于最短档位 10 分钟时，默认提升到 10 分钟
    if (duration <= 600)
    {
      return 600;
    }

    if (duration <= 3600)
    {
      return 3600;
    }

    if (duration <= 21600)
    {
      return 21600;
    }

    if (duration <= 43200)
    {
      return 43200;
    }

    // 超过 12 小时没有更大的正数档位，按永久禁言处理
    return -1;
  }

  /**
   * 移除群成员
   * @param guildId 群组ID
   * @param userId 用户ID
   */
  async kickGuildMember(guildId: string, userId: string): Promise<void>
  {
    const payload = {
      groupId: guildId,
      userId: userId
    };

    const response = await this.bot.http.post(`/group/remove-member?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`移除群成员失败: ${response.msg}`);
    }
  }

  /**
   * 群内消息类型控制（特殊API）
   * @param guildId 群组ID
   * @param types 允许的消息类型数组，为空表示不限制
   */
  async setGroupMessageTypeLimit(guildId: string, types: string[]): Promise<void>
  {
    const payload = {
      groupId: guildId,
      type: types.join(',')
    };

    const response = await this.bot.http.post(`/group/msg-type-limit?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`设置消息类型限制失败: ${response.msg}`);
    }
  }

  /**
   * 设置群组成员角色（给用户添加标签）
   * @param guildId 群组ID
   * @param userId 用户ID
   * @param roleId 角色ID（标签名称）
   */
  async setGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void>
  {
    const payload = {
      groupId: guildId,
      userId: userId,
      tag: roleId
    };

    const response = await this.bot.http.post(`/group/tag/user-relate?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`设置群组成员角色失败: ${response.msg}`);
    }

    // 触发 guild-role-created 事件
    const session = this.bot.session();
    session.type = 'guild-role-created';
    session.platform = 'yunhu';
    session.selfId = this.bot.selfId;
    session.guildId = guildId;
    session.userId = userId;
    session.event.role = {
      id: roleId,
      name: roleId
    };
    this.bot.dispatch(session);
  }

  /**
   * 取消群组成员角色（移除用户标签）
   * @param guildId 群组ID
   * @param userId 用户ID
   * @param roleId 角色ID（标签名称）
   */
  async unsetGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void>
  {
    const payload = {
      groupId: guildId,
      userId: userId,
      tag: roleId
    };

    const response = await this.bot.http.post(`/group/tag/user-relate-cancel?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`取消群组成员角色失败: ${response.msg}`);
    }

    // 触发 guild-role-deleted 事件
    const session = this.bot.session();
    session.type = 'guild-role-deleted';
    session.platform = 'yunhu';
    session.selfId = this.bot.selfId;
    session.guildId = guildId;
    session.userId = userId;
    session.event.role = {
      id: roleId,
      name: roleId
    };
    this.bot.dispatch(session);
  }

  /**
   * 获取群组角色列表（获取群标签列表）
   * @param guildId 群组ID
   * @param next 分页令牌（暂不支持）
   */
  async getGuildRoleList(guildId: string, next?: string): Promise<Universal.List<Universal.GuildRole>>
  {
    const payload = {
      groupId: guildId
    };

    const response = await this.bot.http.post(`/group/tag/list?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`获取群组角色列表失败: ${response.msg}`);
    }

    const roles: Universal.GuildRole[] = (response.data?.list || []).map((tag: Types.GuildTag) => ({
      id: tag.tag,
      name: tag.tag
    }));

    return {
      data: roles,
      next: undefined
    };
  }

  /**
   * 创建群组角色（创建标签）
   * @param guildId 群组ID
   * @param data 角色数据
   */
  async createGuildRole(guildId: string, data: Partial<Universal.GuildRole>): Promise<Universal.GuildRole>
  {
    const payload = {
      groupId: guildId,
      tag: data.name || data.id,
      color: '#FF5733',
      desc: '通过API创建的标签',
      sort: 1
    };

    const response = await this.bot.http.post(`/group/tag/create?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`创建群组角色失败: ${response.msg}`);
    }

    const role: Universal.GuildRole = {
      id: payload.tag,
      name: payload.tag
    };

    // 触发 guild-role-created 事件
    const session = this.bot.session();
    session.type = 'guild-role-created';
    session.platform = 'yunhu';
    session.selfId = this.bot.selfId;
    session.guildId = guildId;
    session.event.role = role;
    this.bot.dispatch(session);

    return role;
  }

  /**
   * 修改群组角色（修改标签）
   * @param guildId 群组ID
   * @param roleId 角色ID（标签名称）
   * @param data 角色数据
   */
  async updateGuildRole(guildId: string, roleId: string, data: Partial<Universal.GuildRole>): Promise<void>
  {
    const payload: Dict = {
      groupId: guildId,
      tag: roleId
    };

    if (data.name && data.name !== roleId)
    {
      payload.newTag = data.name;
    }

    const response = await this.bot.http.post(`/group/tag/edit?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`修改群组角色失败: ${response.msg}`);
    }

    // 触发 guild-role-updated 事件
    const session = this.bot.session();
    session.type = 'guild-role-updated';
    session.platform = 'yunhu';
    session.selfId = this.bot.selfId;
    session.guildId = guildId;
    session.event.role = {
      id: data.name || roleId,
      name: data.name || roleId
    };
    this.bot.dispatch(session);
  }

  /**
   * 删除群组角色（删除标签）
   * @param guildId 群组ID
   * @param roleId 角色ID（标签名称）
   */
  async deleteGuildRole(guildId: string, roleId: string): Promise<void>
  {
    const payload = {
      groupId: guildId,
      tag: roleId
    };

    const response = await this.bot.http.post(`/group/tag/delete?token=${this.token}`, payload);

    if (response.code !== 1)
    {
      throw new Error(`删除群组角色失败: ${response.msg}`);
    }

    // 触发 guild-role-deleted 事件
    const session = this.bot.session();
    session.type = 'guild-role-deleted';
    session.platform = 'yunhu';
    session.selfId = this.bot.selfId;
    session.guildId = guildId;
    session.event.role = {
      id: roleId,
      name: roleId
    };
    this.bot.dispatch(session);
  }
}
