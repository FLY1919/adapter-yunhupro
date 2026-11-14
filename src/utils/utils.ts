import { h, Universal, Context, Session, Bot } from 'koishi';
import { yunhuEmojiMap } from './emoji';
import type { YunhuBot } from '../bot/bot';
import { getMediaProxyUrl } from './media-proxy';
import * as Yunhu from './types';

import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export * from './types';

interface FfmpegBuilder
{
  input(path: string): FfmpegBuilder;
  outputOption(...args: string[]): FfmpegBuilder;
  run(format: string, output: string): Promise<unknown>;
}

interface FfmpegService
{
  builder(): FfmpegBuilder;
}

export const decodeUser = (user: Yunhu.Sender): Universal.User => ({
  id: user.senderId,
  name: user.senderNickname,
  isBot: false,
});

// 云湖身份等级到 Koishi 身份名的映射
const KOISHI_ROLE_MAP: Record<Yunhu.Sender['senderUserLevel'], string> = {
  owner: 'owner',
  administrator: 'admin',
  member: 'member',
  unknown: 'member',
};

function decodeRoles(sender: Yunhu.Sender): Universal.GuildRole[]
{
  const role = KOISHI_ROLE_MAP[sender.senderUserLevel] ?? 'member';
  return [{ id: role, name: role }];
}

function decodeAuthor(sender: Yunhu.Sender, bot: YunhuBot): Universal.User & Universal.GuildMember
{
  const user: Universal.User = {
    id: sender.senderId,
    name: sender.senderNickname,
    avatar: getMediaProxyUrl(sender.senderAvatarUrl, 'image', bot),
  };

  return {
    ...user,
    user,
    roles: decodeRoles(sender),
    userId: user.id,
    username: user.name,
    nickname: user.name,
  };
}

function decodeYunhuEmoji(text: string): string
{
  if (!text) return '';
  return text.replace(/\[\..+?\]/g, (match) =>
  {
    return yunhuEmojiMap.get(match) || match;
  });
}

export async function clearMsg(bot: YunhuBot, message: Yunhu.Message, sender: Yunhu.Sender): Promise<string>
{
  let textContent = message.content.text || '';
  const atUserIds = message.content.at;

  // 存在 at 信息，则进行处理
  if (atUserIds && Array.isArray(atUserIds) && atUserIds.length > 0)
  {
    // @全体成员
    if (atUserIds.includes('all'))
    {
      // 匹配 "@全体成员" 及其后的可选空格或零宽空格
      textContent = textContent.replace(/@全体成员[\s\u200b]?/g, h('at', { type: 'all' }).toString());
    }

    const validUserIds = atUserIds.filter(id => id !== 'all');
    if (validUserIds.length > 0)
    {
      // @用户名
      // 正则表达式匹配 @后跟用户名（可以包含空格），直到遇到一个零宽字符
      const mentionRegex = /@([^@\u200b\u2068\u2069\u2066\u2067]+)[\u200b\u2068\u2069\u2066\u2067]/g;
      let match;
      const mentionedNames: string[] = [];
      while ((match = mentionRegex.exec(textContent)) !== null)
      {
        mentionedNames.push(match[1].trim());
      }

      // 按首次出现顺序获取唯一的用户名
      const uniqueMentionedNames = [...new Set(mentionedNames)];

      // 创建从用户名到用户ID的映射
      const nameToIdMap = new Map<string, string>();
      uniqueMentionedNames.forEach((name, index) =>
      {
        if (index < validUserIds.length)
        {
          nameToIdMap.set(name, validUserIds[index]);
        }
      });

      textContent = textContent.replace(mentionRegex, (match, rawName) =>
      {
        const name = rawName.trim();
        const id = nameToIdMap.get(name);
        return id ? h.at(id, { name }).toString() : match;
      });
    }
  }

  // 移除文本中残留的零宽字符并解码表情
  textContent = textContent.replace(/[\u200b\u2068\u2069\u2066\u2067]/g, '');
  textContent = decodeYunhuEmoji(textContent);

  // 处理其他媒体内容
  if (message.content.imageUrl)
  {
    textContent += h.image(getMediaProxyUrl(message.content.imageUrl, 'image', bot), { title: message.content.imageName, width: message.content.imageWidth, height: message.content.imageHeight }).toString();
  } else if (message.content.imageName)
  {
    textContent += h.image(getMediaProxyUrl(bot.config.resourceEndpoint + message.content.imageName, 'image', bot)).toString();
  }
  if (message.content.fileUrl)
  {
    textContent += h('file', { src: getMediaProxyUrl(message.content.fileUrl, 'file', bot), name: message.content.fileName }).toString();
  } else if (message.content.fileKey)
  {
    const fileBase = bot.config.resourceFileEndpoint || bot.config.resourceEndpoint;
    textContent += h('file', { src: getMediaProxyUrl(fileBase + message.content.fileKey, 'file', bot), name: message.content.fileName }).toString();
  }

  if (message.content.videoUrl)
  {
    textContent += h('video', {
      src: getMediaProxyUrl(
        bot.config.resourceVideoEndpoint + message.content.videoUrl,
        'video',
        bot,
      ),
      duration: message.content.videoDuration
    }
    ).toString();
  }

  if (message.content.audioUrl)
  {
    textContent += h('audio',
      {
        src: getMediaProxyUrl(
          bot.config.resourceAudioEndpoint + message.content.audioUrl,
          'audio',
          bot,
        ),
        duration: message.content.audioDuration
      }
    ).toString();
  }
  return textContent;
}

function assignSessionChannel(
  session: Session,
  chatId: string,
  chatType: 'group' | 'bot',
  userId: string,
)
{
  const isDirect = chatType === 'bot';
  const channelId = isDirect ? `private:${userId}` : `group:${chatId}`;
  session.userId = userId;
  session.channelId = channelId;
  session.isDirect = isDirect;
  session.guildId = isDirect ? undefined : chatId;
  session.event.channel = { id: channelId, type: isDirect ? 1 : 0 };

  if (isDirect)
  {
    delete session.event.guild;
    delete session.event.member;
    if (session.event.author)
    {
      delete (session.event.author as Partial<Universal.GuildMember>).roles;
    }
  } else
  {
    session.event.guild = { id: chatId };
  }
}

export async function adaptSession(bot: YunhuBot, input: Yunhu.YunhuEvent)
{
  switch (input.header.eventType)
  {
    case 'message.receive.normal':
    case 'message.receive.instruction': {
      const { sender, message, chat } = input.event as Yunhu.MessageEvent;
      let content: string;

      if (message.contentType === 'tip' && message.content.text &&
        (message.content.text.includes('添加为群管理员')))
      {
        const session: Session = bot.session({
          type: 'guild-role-updated',
          platform: 'yunhu',
          selfId: bot.selfId,
          timestamp: message.sendTime,
          member: {
            roles: decodeRoles(sender),
          },
          user: {
            id: sender.senderId,
            name: sender.senderNickname,
            avatar: getMediaProxyUrl(sender.senderAvatarUrl, 'image', bot),
          },
          author: decodeAuthor(sender, bot),
          message: {
            id: message.msgId,
            content: message.content.text,
            elements: h.parse(message.content.text),
          },
        });
        assignSessionChannel(session, chat.chatId, message.chatType, sender.senderId);
        bot.logInfo('触发 guild-role-updated 事件：', session);
        bot.dispatch(session);
        return;
      }

      // 指令
      if (message.commandName)
      {
        const commandName = message.commandName;
        if (message.contentType === 'form' && message.content.formJson)
        {
          // 自定义输入指令：将表单数据序列化为 JSON 字符串作为参数。
          const formJsonString = JSON.stringify(message.content.formJson);
          content = `/${commandName} '${formJsonString}'`;
        } else
        {
          const baseContent = await clearMsg(bot, message, sender);
          // 直接发送的指令：文本以 /指令名 开头
          if (baseContent.startsWith(`/${commandName}`))
          {
            content = baseContent;
          } else
          {
            // 普通指令：文本是参数，在前面加上指令
            content = `/${commandName} ${baseContent}`.trim();
          }
        }
      } else
      {
        // 普通消息
        content = await clearMsg(bot, message, sender);
      }

      // 触发 interaction/command 事件
      if (message.commandName)
      {
        const interactionSessionPayload = {
          type: 'interaction/command',
          platform: 'yunhu',
          selfId: bot.selfId,
          userId: sender.senderId,
          channelId: message.chatType === 'bot' ? `private:${sender.senderId}` : `group:${chat.chatId}`,
          guildId: message.chatType === 'group' ? chat.chatId : undefined,
          user: {
            id: sender.senderId,
            name: sender.senderNickname,
            avatar: getMediaProxyUrl(sender.senderAvatarUrl, 'image', bot),
          },
          member: {
            roles: decodeRoles(sender),
            avatar: getMediaProxyUrl(sender.senderAvatarUrl, 'image', bot),
          },
          author: decodeAuthor(sender, bot),
          message: {
            id: message.msgId,
            content: content,
            elements: h.parse(content),
          },
          event: {
            command: message.commandName,
            argv: content,
          },
        };
        const interactionSession = bot.session(interactionSessionPayload);
        assignSessionChannel(interactionSession, chat.chatId, message.chatType, sender.senderId);
        bot.logInfo('触发 interaction/command 事件：', interactionSession);
        bot.dispatch(interactionSession);
      }


      const sessionPayload = {
        type: 'message' as const,
        platform: 'yunhu',
        selfId: bot.selfId,
        timestamp: message.sendTime,
        member: {
          roles: decodeRoles(sender),
          avatar: getMediaProxyUrl(sender.senderAvatarUrl, 'image', bot),
        },
        user: {
          id: sender.senderId,
          name: sender.senderNickname,
          avatar: getMediaProxyUrl(sender.senderAvatarUrl, 'image', bot),
        },
        author: decodeAuthor(sender, bot),
        message: {
          id: message.msgId,
          content: content,
          elements: h.parse(content),
        },
      };

      const session: Session = bot.session(sessionPayload);
      session.content = content;
      assignSessionChannel(session, chat.chatId, message.chatType, sender.senderId);

      if (message.chatType === 'group')
      {
        session.event.member = {
          user: sessionPayload.user,
          name: sessionPayload.user.name,
          avatar: getMediaProxyUrl(sessionPayload.user.avatar, 'image', bot),
          roles: sessionPayload.member.roles,
        };
      }

      if (message.parentId)
      {
        try
        {
          let quote: Universal.Message;
          try
          {
            quote = await bot.getMessage(session.channelId, message.parentId);
            if (quote.content && !quote.elements?.length)
            {
              quote.elements = h.parse(quote.content);
            }
          } catch (error)
          {
            bot.loggerWarn(`Failed to get quote message ${message.parentId}:`, error);
            quote = { id: message.parentId };
          }

          if (message.content.parentImgName)
          {
            try
            {
              const imageUrl = bot.config.resourceEndpoint + message.content.parentImgName;
              const imageElement = h.image(getMediaProxyUrl(imageUrl, 'image', bot));
              quote.content = imageElement.toString();
              quote.elements = [imageElement];
            } catch (error)
            {
              bot.loggerWarn(`Failed to process quoted image content for ${message.parentId}:`, error);
            }
          }

          if (!quote.channel)
          {
            quote.channel = { id: session.channelId, type: 0 };
          }

          if (message.chatType === 'bot')
          { // isDirect
            quote.channel.type = 1; // DIRECT	1	私聊频道
          } else
          { // isGroup
            quote.channel.type = 0; // TEXT	0	文本频道
          }

          session.quote = quote;

        } catch (error)
        {
          bot.loggerWarn(`Failed to process quote ${message.parentId}:`, error);
          session.quote = { id: message.parentId }; // Final fallback.
        }
      }

      bot.logInfo('分发session内容：', session);
      bot.dispatch(session);
      return;
    }

    // 其他事件保持不变
    default: {
      const session = bot.session();
      session.setInternal(bot.platform, input);
      switch (input.header.eventType)
      {
        // 机器人被关注事件
        case 'bot.followed': {
          session.type = 'friend-added';
          const event = input.event as Yunhu.BotStatusEvent;
          assignSessionChannel(session, event.chatId, event.chatType, event.userId);
          session.event.user.name = event.nickname;
          break;
        }
        // 机器人被取消关注事件
        case 'bot.unfollowed': {
          session.type = 'friend-deleted';
          const event = input.event as Yunhu.BotStatusEvent;
          assignSessionChannel(session, event.chatId, event.chatType, event.userId);
          session.event.user.name = event.nickname;
          session.event.user.avatar = event.avatarUrl;
          break;
        }
        // 用户加入群聊事件
        case 'group.join': {
          const event = input.event as Yunhu.GroupMemberJoinedEvent;
          session.type = 'guild-member-added';
          assignSessionChannel(session, event.chatId, event.chatType, event.userId);
          session.event.user.name = event.nickname;
          session.event.user.avatar = event.avatarUrl;
          session.operatorId = event.userId; // 载荷中没有操作者，假定是自己加入
          break;
        }
        // 用户退出群聊事件
        case 'group.leave': {
          const event = input.event as Yunhu.GroupMemberLeavedEvent;
          session.type = 'guild-member-removed';
          assignSessionChannel(session, event.chatId, event.chatType, event.userId);
          session.event.user.name = event.nickname;
          session.event.user.avatar = event.avatarUrl;
          session.operatorId = event.userId; // 载荷中没有操作者，假定是自己退出
          session.subtype = 'leave';
          break;
        }
        // 快捷菜单事件
        case 'bot.shortcut.menu': {
          session.type = 'interaction/button';
          const event = input.event as Yunhu.BotShortcutMenuEvent;
          assignSessionChannel(session, event.chatId, event.chatType, event.senderId);
          session.event.button = { id: event.menuId };
          break;
        }
        // 按钮点击事件
        case 'button.report.inline': {
          session.type = 'interaction/button';
          const event = input.event as Yunhu.ButtonReportInlineEvent;
          assignSessionChannel(session, event.chatId, event.chatType, event.senderId);
          session.messageId = event.msgId;
          session.event.button = { id: event.buttonId };
          break;
        }
        default:
          bot.loggerError(`未处理的事件类型: ${input.header.eventType}`, input);
          return;
      }

      bot.logInfo('分发session内容：', session);
      bot.dispatch(session);
      return;
    }
  }
}

/**
 * 将 rgba 颜色字符串转换为 ffmpeg 使用的 0xRRGGBB 格式
 * @param rgbaColor - 例如 "rgba(128, 0, 128, 1)"
 * @returns ffmpeg兼容的十六进制颜色, 例如 "0x800080"
 */
export function parseRgbaToHex(rgbaColor: string): string
{
  const match = rgbaColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match)
  {
    // 如果格式不匹配，返回一个默认颜色（例如紫色）
    return '0x800080';
  }
  const r = parseInt(match[1]).toString(16).padStart(2, '0');
  const g = parseInt(match[2]).toString(16).padStart(2, '0');
  const b = parseInt(match[3]).toString(16).padStart(2, '0');
  return `0x${r}${g}${b}`;
}

/**
 * 封装的视频压缩函数
 * @param bot - YunhuBot 实例
 * @param videoBuffer - 需要压缩的视频 Buffer
 * @param maxSize - 最大允许大小
 * @returns 压缩后的视频 Buffer
 */
export async function compressVideo(bot: YunhuBot, videoBuffer: Buffer, maxSize: number): Promise<Buffer>
{
  bot.logInfo(`视频文件大小超过限制，启动快速压缩...`);

  let tempInput: string | null = null;
  let tempOutput: string | null = null;

  try
  {
    tempInput = join(tmpdir(), `compress_input_${Date.now()}.mp4`);
    writeFileSync(tempInput, videoBuffer);

    const originalSize = videoBuffer.length;
    const sizeRatio = originalSize / (maxSize * 0.9);
    const crfIncrement = 6 * Math.log2(sizeRatio);
    const targetCrf = Math.min(Math.ceil(28 + crfIncrement), 45);

    bot.logInfo(`原始/目标大小比例: ${sizeRatio.toFixed(2)}x, 估算目标CRF: ${targetCrf}`);

    tempOutput = join(tmpdir(), `compress_output_${Date.now()}.mp4`);

    const ffmpeg = (bot.ctx as Context & { ffmpeg: FfmpegService }).ffmpeg;
    await ffmpeg.builder()
      .input(tempInput)
      .outputOption('-c:v', 'libx264')
      .outputOption('-crf', String(targetCrf))
      .outputOption('-preset', 'fast')
      .outputOption('-c:a', 'copy') // 默认保留原音频流
      .run('file', tempOutput);

    const compressedBuffer = readFileSync(tempOutput);
    bot.logInfo(`压缩后视频大小: ${(compressedBuffer.length / (1024 * 1024)).toFixed(2)}MB`);

    if (compressedBuffer.length > maxSize)
    {
      throw new Error(`视频压缩后大小仍然超过限制`);
    }

    return compressedBuffer;
  } catch (error)
  {
    bot.loggerError('视频压缩过程中发生错误:', error);
    throw error; // 将错误向上抛出
  } finally
  {
    if (tempInput) { try { unlinkSync(tempInput); } catch (e) { } }
    if (tempOutput) { try { unlinkSync(tempOutput); } catch (e) { } }
  }
}
