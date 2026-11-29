import { Context, h, Dict, MessageEncoder, Fragment } from 'koishi';
import { YunhuBot } from './bot';
import { Button, SizeLimitError } from '../utils/types';
import { buildAudioA2uiJsonl, getA2uiElementContent, resolveAudioA2uiUrl } from './a2ui';
import { buildForwardAuthorLink, resolveForwardAuthor } from './forward-author';

function isHtmlMixedMedia(bot: YunhuBot): boolean
{
  return (bot.config.mixedMediaFormat || 'html') !== 'markdown';
}

function isHtmlWebProxyMixedMedia(bot: YunhuBot): boolean
{
  return (bot.config.mixedMediaFormat || 'html') === 'html-webproxy';
}

function getMixedMediaImageStyle(bot: YunhuBot): string
{
  const maxWidth = bot.config.HTML_max_width ?? 30;
  return `max-width:${maxWidth}%;height:auto;`;
}

function wrapBlockHtml(content: string): string
{
  return `<div>${content}</div>`;
}

function getFileSource(attrs: Dict): string
{
  return String(attrs.src || attrs.url || '').trim();
}

function getFileName(attrs: Dict): string | undefined
{
  for (const key of ['name', 'filename', 'title'])
  {
    const value = attrs[key];
    if (typeof value === 'string' && value.trim())
    {
      return value.trim();
    }
  }
  return undefined;
}

function setMixedTextMode(context: { sendType?: 'text' | 'image' | 'video' | 'file' | 'markdown' | 'html' | 'html-webproxy' | 'a2ui'; }, bot: YunhuBot)
{
  context.sendType = isHtmlMixedMedia(bot) ? 'html' : 'markdown';
}

type ForwardElement = ReturnType<typeof h.normalize>[number];

interface ForwardRenderContext
{
  bot: YunhuBot;
  text: string;
  markdown: string;
  html: string;
  insideAnchor: boolean;
  render: (children: Fragment) => Promise<void>;
}

function escapeHtml(text: string): string
{
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const HTML_TEXT_STYLE = 'color:CanvasText;color-scheme:light dark;';
const HTML_LINK_STYLE = 'color:LinkText;text-decoration:underline;';

function openHtmlLink(href: string, extraAttrs = '', style = HTML_LINK_STYLE): string
{
  const extra = extraAttrs ? ` ${extraAttrs}` : '';
  return `<a href="${escapeHtml(href)}"${extra} style="${style}">`;
}

function wrapHtmlMessage(content: string): string
{
  return content ? `<div style="${HTML_TEXT_STYLE}">${content}</div>` : content;
}

const AUTO_LINK_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const URL_TRAILING_PUNCTUATION = /[.,;!?、。，；：！？》】”’"')\]]+$/;

function stripUrlTrailingPunctuation(rawUrl: string): string
{
  return rawUrl.replace(URL_TRAILING_PUNCTUATION, '');
}

// 纯文本里的 http(s) 链接转成可点击 <a>，其余内容仍做 HTML 转义
function escapeHtmlWithAutoLink(text: string): string
{
  let result = '';
  let cursor = 0;

  for (const match of text.matchAll(AUTO_LINK_PATTERN))
  {
    const start = match.index;
    result += escapeHtml(text.slice(cursor, start));

    const rawUrl = match[0];
    const url = stripUrlTrailingPunctuation(rawUrl);
    if (url)
    {
      const escapedUrl = escapeHtml(url);
      result += `${openHtmlLink(url, 'target="_blank" rel="noopener noreferrer"')}${escapedUrl}</a>`;
    }

    // 被裁掉的结尾标点保留在链接文本外
    result += escapeHtml(rawUrl.slice(url.length));
    cursor = start + rawUrl.length;
  }

  result += escapeHtml(text.slice(cursor));
  return result;
}

function escapeHtmlText(text: string, insideAnchor: boolean): string
{
  // 显式 <a> 内不再自动包一层链接，避免嵌套 <a>
  return insideAnchor ? escapeHtml(text) : escapeHtmlWithAutoLink(text);
}

function getForwardName(attrs: Dict): string
{
  return String(attrs.name || attrs.nickname || attrs.username || attrs.userName || attrs.id || attrs.userId || '匿名');
}

function getBotForwardName(bot: YunhuBot): string
{
  return String(bot.user?.name || '机器人');
}

function extractForwardAuthor(node: ForwardElement): Dict | null
{
  if (typeof node === 'string') return null;
  if (node.type !== 'author') return null;
  return node.attrs ?? {};
}

// 从转发消息属性里取显式名称，取不到返回空串
function getForwardExplicitName(attrs: Dict | null): string
{
  return String(attrs?.name || attrs?.nickname || attrs?.username || attrs?.userName || '');
}

// 从转发消息属性里取发送者 ID（优先 id，其次 userId/uin）
function getForwardAuthorId(attrs: Dict | null): string
{
  const raw = attrs?.id ?? attrs?.userId ?? attrs?.uin;
  return raw == null ? '' : String(raw);
}

// 构造头部作者名：知道 ID 时把名称渲染为可点击的个人卡片超链接
async function renderForwardAuthorName(bot: YunhuBot, attrs: Dict | null): Promise<string>
{
  const explicitName = getForwardExplicitName(attrs);
  const explicitId = getForwardAuthorId(attrs);
  // 优先用条目自带的作者 ID；条目完全没有作者信息时，按机器人本人处理，
  // 这样展示的名称和超链接都指向机器人自己
  const authorId = explicitId || (explicitName ? '' : bot.selfId);
  // 解析失败时的兜底显示：显式名称 > 显式 ID > 机器人名
  const fallbackName = explicitName || explicitId || getBotForwardName(bot);

  // 没有 ID 时退化为普通加粗名称
  if (!authorId)
  {
    return `<strong>${escapeHtml(fallbackName)}</strong>`;
  }

  // 通过 getUser 判断身份，决定链接 type 是 user 还是 bot
  const resolved = await resolveForwardAuthor(bot, authorId);
  if (!resolved)
  {
    return `<strong>${escapeHtml(fallbackName)}</strong>`;
  }

  const name = explicitName || resolved.name || fallbackName;
  const href = buildForwardAuthorLink(resolved.id, resolved.isBot);
  return `<strong>${openHtmlLink(href)}${escapeHtml(name)}</a></strong>`;
}

// 预扫描转发内容里的作者 ID 并并行解析，避免逐条消息串行请求
async function prewarmForwardAuthors(bot: YunhuBot, fragment: Fragment): Promise<void>
{
  const ids = new Set<string>();
  // 缺省作者是机器人自己，一并预解析
  if (bot.selfId) ids.add(bot.selfId);

  const visit = (children: Fragment) =>
  {
    for (const node of h.normalize(children))
    {
      if (typeof node === 'string') continue;
      if (node.type === 'message' || node.type === 'author')
      {
        const id = getForwardAuthorId(node.attrs ?? {});
        if (id) ids.add(id);
      }
      if (node.children?.length) visit(node.children);
    }
  };

  visit(fragment);
  await Promise.all([...ids].map(id => resolveForwardAuthor(bot, id)));
}

function formatForwardTime(time?: string | number): string
{
  if (time == null) return '';
  const value = Number(time);
  if (!Number.isFinite(value)) return '';
  const timestamp = value < 1e12 ? value * 1000 : value;
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const FORWARD_MEDIA_LINK_STYLE = 'display:flex;flex-direction:column;align-items:flex-start;box-sizing:border-box;width:100%;margin:8px 0;padding:12px;border:1px solid GrayText;border-radius:8px;background:Canvas;color:CanvasText;text-decoration:none;';

function getForwardMediaText(attrs: Dict, fallback: string): string
{
  return String(attrs.name || attrs.filename || fallback);
}

function getForwardMediaName(attrs: Dict, fallback: string): string
{
  return escapeHtml(getForwardMediaText(attrs, fallback));
}

function renderForwardMediaIcon(label: string, background: string): string
{
  return `<span style="display:block;box-sizing:border-box;flex:none;width:42px;height:42px;line-height:42px;border-radius:12px;background:${background};color:#fff;font-size:11px;font-weight:700;letter-spacing:.5px;text-align:center;">${label}</span>`;
}

function renderForwardAudioCard(url: string, attrs: Dict): string
{
  const title = getForwardMediaName(attrs, '语音');
  const icon = renderForwardMediaIcon('MP3', '#22c55e');

  return `${openHtmlLink(url, 'target="_blank" rel="noopener noreferrer"', FORWARD_MEDIA_LINK_STYLE)}${icon}<span style="box-sizing:border-box;width:100%;margin-top:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:CanvasText;font-size:12px;text-align:left;text-decoration:underline;">${title}</span><span style="margin-top:2px;color:GrayText;font-size:12px;text-align:left;">点击播放</span></a>`;
}

function renderForwardVideoCard(url: string, attrs: Dict): string
{
  const title = getForwardMediaName(attrs, '视频');
  const icon = renderForwardMediaIcon('MP4', '#111827');
  return `${openHtmlLink(url, 'target="_blank" rel="noopener noreferrer"', FORWARD_MEDIA_LINK_STYLE)}${icon}<span style="box-sizing:border-box;width:100%;margin-top:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:CanvasText;font-size:12px;font-weight:600;text-align:left;text-decoration:underline;">${title}</span><span style="margin-top:2px;color:GrayText;font-size:12px;text-align:left;">点击播放视频</span></a>`;
}

function renderForwardFileCard(url: string, attrs: Dict, resolvedFileName = ''): string
{
  const rawName = getForwardMediaText(attrs, '文件');
  const title = escapeHtml(rawName);
  const extension = /\.([a-z0-9]{1,8})$/i.exec(resolvedFileName || rawName)?.[1]?.toUpperCase() || 'FILE';
  const icon = renderForwardMediaIcon(extension, '#f59e0b');

  return `${openHtmlLink(url, 'target="_blank" rel="noopener noreferrer"', FORWARD_MEDIA_LINK_STYLE)}${icon}<span style="box-sizing:border-box;width:100%;margin-top:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:CanvasText;font-size:12px;font-weight:600;text-align:left;text-decoration:underline;">${title}</span><span style="margin-top:2px;color:GrayText;font-size:12px;text-align:left;">点击查看文件</span></a>`;
}

async function renderForwardContent(bot: YunhuBot, fragment: Fragment): Promise<string>
{
  const context: ForwardRenderContext = {
    bot,
    text: '',
    markdown: '',
    html: '',
    insideAnchor: false,
    render: async (children) =>
    {
      for (const child of h.normalize(children))
      {
        await renderForwardElement(context, child);
      }
    },
  };

  await context.render(fragment);

  if (context.html.trim())
  {
    return context.html.trim();
  }
  if (context.markdown.trim())
  {
    return escapeHtml(context.markdown.trim()).replace(/\n/g, '<br>');
  }
  return escapeHtml(context.text.trim()).replace(/\n/g, '<br>');
}

async function renderForwardMessage(bot: YunhuBot, attrs: Dict, children: Fragment): Promise<string>
{
  const nodes = h.normalize(children);
  let authorAttrs: Dict | null = null;
  const content: ForwardElement[] = [];

  for (const node of nodes)
  {
    const extracted = extractForwardAuthor(node);
    if (extracted)
    {
      authorAttrs = extracted;
      continue;
    }
    content.push(node);
  }

  const body = await renderForwardContent(bot, content);
  if (!body) return '';
  const name = await renderForwardAuthorName(bot, authorAttrs || attrs);
  const time = formatForwardTime(attrs.time);
  const timeText = time ? ` <span style="color:GrayText;font-size:12px;">${time}</span>` : '';
  return `<div style="margin:8px 0;padding:10px 12px;border:1px solid GrayText;border-radius:8px;background:Canvas;color:CanvasText;"><div style="font-size:12px;line-height:1.4;margin-bottom:6px;color:GrayText;">${name}${timeText}</div><div style="font-size:14px;line-height:1.6;word-break:break-word;color:CanvasText;">${body}</div></div>`;
}

async function renderForwardCard(bot: YunhuBot, fragment: Fragment): Promise<string>
{
  // 先并行解析作者信息，后续渲染直接命中缓存
  await prewarmForwardAuthors(bot, fragment);

  const nodes = h.normalize(fragment);
  const cards: string[] = [];

  for (const node of nodes)
  {
    if (typeof node === 'string')
    {
      const card = await renderForwardMessage(bot, { name: getBotForwardName(bot) }, [node]);
      if (card) cards.push(card);
      continue;
    }

    if (node.type === 'message' && node.attrs.forward)
    {
      const nested = await renderForwardCard(bot, node.children ?? []);
      if (nested) cards.push(nested);
      continue;
    }

    if (node.type === 'figure')
    {
      const nested = await renderForwardCard(bot, node.children ?? []);
      if (nested) cards.push(nested);
      continue;
    }

    if (node.type === 'message')
    {
      const card = await renderForwardMessage(bot, node.attrs, node.children ?? []);
      if (card) cards.push(card);
      continue;
    }

    const card = await renderForwardMessage(bot, { name: getBotForwardName(bot) }, [node]);
    if (card) cards.push(card);
  }

  if (!cards.length) return '';

  return `<details style="width:100%;box-sizing:border-box;border:1px solid GrayText;border-radius:10px;background:Canvas;color:CanvasText;overflow:hidden;"><summary style="list-style:none;cursor:pointer;padding:10px 12px;background:Canvas;border-bottom:1px solid GrayText;font-size:14px;font-weight:600;color:CanvasText;">合并聊天记录</summary><div style="padding:8px 10px;">${cards.join('')}</div></details>`;
}

async function renderForwardElement(context: ForwardRenderContext, element: ForwardElement)
{
  if (typeof element === 'string')
  {
    context.text += element;
    context.markdown += element;
    context.html += escapeHtmlText(element, context.insideAnchor);
    return;
  }

  const { type, attrs, children = [] } = element;

  switch (type)
  {
    case 'text':
      {
        const content = String(attrs.content || '').replace(/<br>/g, '\n');
        context.text += content;
        context.markdown += content;
        context.html += escapeHtmlText(content, context.insideAnchor).replace(/\n/g, '<br>');
        break;
      }
    case 'br':
      context.text += '\n';
      context.markdown += '\n';
      context.html += '<br>';
      break;
    case 'p':
      context.text += '\n';
      context.markdown += '\n';
      context.html += '<p>';
      await context.render(children);
      context.html += '</p>';
      break;
    case 'a':
      context.html += openHtmlLink(String(attrs.href || ''));
      const previousInsideAnchor = context.insideAnchor;
      context.insideAnchor = true;
      try
      {
        await context.render(children);
      } finally
      {
        context.insideAnchor = previousInsideAnchor;
      }
      context.html += '</a>';
      break;
    case 'img':
    case 'image':
      {
        const src = String(attrs.src || attrs.url || '');
        if (src)
        {
          const uploadImage = await context.bot.internal.uploadImageKey(src);
          const imageStyle = getMixedMediaImageStyle(context.bot);
          const imageName = getForwardMediaText(attrs, '');
          const caption = imageName
            ? `<div style="display:block;margin-top:4px;color:GrayText;font-size:12px;text-align:left;text-decoration:none;">${escapeHtml(imageName)}</div>`
            : '';
          if (isHtmlWebProxyMixedMedia(context.bot))
          {
            const previewUrl = context.bot.buildExternalMediaUrl(uploadImage.url);
            context.html += wrapBlockHtml(`${openHtmlLink(previewUrl)}<img src="${escapeHtml(uploadImage.url)}" alt="picture" style="${imageStyle}">${caption}</a>`);
          } else
          {
            context.html += wrapBlockHtml(`<img src="${escapeHtml(uploadImage.url)}" alt="picture" style="${imageStyle}">${caption}`);
          }
        }
        break;
      }
    case 'video':
      {
        const src = getFileSource(attrs);
        if (src)
        {
          const uploadVideo = await context.bot.internal.uploadVideoKey(src);
          const previewUrl = context.bot.buildExternalMediaUrl(uploadVideo.url);
          context.html += renderForwardVideoCard(previewUrl, attrs);
        }
        break;
      }
    case 'audio':
      {
        const src = getFileSource(attrs);
        if (src)
        {
          const uploadAudio = await context.bot.internal.uploadAudioKey(src);
          const previewUrl = context.bot.buildExternalMediaUrl(uploadAudio.url);
          context.html += renderForwardAudioCard(previewUrl, attrs);
        }
        break;
      }
    case 'file':
      {
        const src = getFileSource(attrs);
        if (src)
        {
          const uploadFile = await context.bot.internal.uploadFileKey(src, getFileName(attrs));
          const previewUrl = context.bot.buildExternalMediaUrl(uploadFile.url);
          context.html += renderForwardFileCard(previewUrl, attrs, uploadFile.fileName);
        }
        break;
      }
    case 'message':
      await context.render(children);
      break;
    default:
      await context.render(children);
      break;
  }
}

export async function fragmentToPayload(bot: YunhuBot, fragment: Fragment): Promise<{ contentType: string; content: any; }>
{
  const elements = h.normalize(fragment);
  if (!elements.length) return null;

  // 创建一个模拟的上下文，用于收集状态
  const context = {
    bot,
    sendType: undefined,
    text: '',
    markdown: '',
    html: '',
    atPayload: [],
    buttons: [],
    imageKey: undefined,
    fileKey: undefined,
    fileName: undefined,
    videoKey: undefined,
    a2uiMessages: '',
    // editMessage不支持分段发送，所以flush是空操作
    flush: async () => { },
    // render需要递归调用_visit
    render: async (children) =>
    {
      for (const child of children)
      {
        await _visit(context, child);
      }
    },
  };

  await context.render(elements);

  const { sendType, text, markdown, html, atPayload, imageKey, fileKey, fileName, videoKey, buttons, a2uiMessages } = context;

  if (!imageKey && !fileKey && !videoKey && !text.trim() && !markdown.trim() && !html.trim() && !buttons.length && !a2uiMessages)
  {
    return null;
  }

  const finalContentType = sendType === 'html-webproxy' ? 'html' : (sendType || 'text');
  const finalContent: any = {};

  if (finalContentType === 'text')
  {
    finalContent.text = text;
  } else if (finalContentType === 'markdown')
  {
    finalContent.text = markdown;
  } else if (finalContentType === 'html')
  {
    finalContent.text = wrapHtmlMessage(html);
  } else if (finalContentType === 'a2ui')
  {
    finalContent.text = a2uiMessages;
  }

  if (imageKey) finalContent.imageKey = imageKey;
  if (fileKey)
  {
    finalContent.fileKey = fileKey;
    if (fileName) finalContent.fileName = fileName;
  }
  if (videoKey) finalContent.videoKey = videoKey;
  if (atPayload.length > 0) finalContent.at = atPayload;
  if (buttons.length > 0) finalContent.buttons = [buttons];

  if (!finalContent.text)
  {
    finalContent.text = '';
  }

  return { contentType: finalContentType, content: finalContent };
}

export class YunhuMessageEncoder extends MessageEncoder<Context, YunhuBot>
{
  // 使用 payload 存储待发送的消息
  private payload: Dict;
  private message: h[] = [];
  private sendType: 'text' | 'image' | 'video' | 'file' | 'markdown' | 'html' | 'html-webproxy' | 'a2ui' | undefined = undefined;
  private html = "";
  private text = "";
  private markdown = "";
  private atPayload: string[] = [];
  private buttons: Button[] = [];
  private a2uiMessages = '';
  private fileName: string | undefined = undefined;
  private messageId: string;

  getMessageId(): string
  {
    return this.messageId;
  }

  async prepare()
  {
    let [type, id] = this.channelId.split(':');
    const recvId = id;
    const recvType = type === 'private' ? 'user' : type;

    // 初始化 payload
    this.payload = {
      recvId,
      recvType,
      contentType: 'text',
      content: {
        imageKey: undefined,
        fileKey: undefined,
        fileName: undefined,
        videoKey: undefined,
        text: ''
      },
      parentId: this.session.quote ? this.session.quote.id : undefined
    };
  }

  // 将发送好的消息添加到 results 中
  async addResult(data: any)
  {
    const message = data;
    const session = this.bot.session();
    session.type = 'send';
    session.channelId = this.channelId;
    session.isDirect = this.channelId.startsWith('private:') || this.session?.isDirect || false;
    session.guildId = this.session?.guildId;
    if (!session.guildId && !session.isDirect)
    {
      const [type, id] = this.channelId.split(':');
      if (type === 'group')
      {
        session.guildId = id;
      }
    }
    session.userId = this.bot.selfId;
    session.event.user = {
      id: this.bot.selfId,
      name: this.bot.user?.name,
      avatar: this.bot.user?.avatar,
      isBot: true,
    };
    const elements = [...(this.message.length ? this.message : this.session?.elements || [])];
    session.event.message = {
      id: message.msgId,
      elements,
      content: elements.join(''),
      user: session.event.user,
    };
    if (this.session?.quote)
    {
      session.event.message.quote = this.session.quote;
    }
    this.results.push(session.event.message);
    session.app.emit(session, 'send', session);
  }

  // 发送缓冲区内的消息
  async flush()
  {
    async function reset()
    {
      this.payload.content.text = '';
      this.sendType = undefined;
      this.payload.content.imageKey = undefined;
      this.payload.content.fileKey = undefined;
      this.payload.content.fileName = undefined;
      this.payload.content.videoKey = undefined;
      this.fileName = undefined;
      this.payload.contentType = 'text';
      this.html = "";
      this.text = "";
      this.markdown = "";
      this.a2uiMessages = '';
      this.message = [];
      this.atPayload = [];
      this.buttons = [];
      delete this.payload.content.at;
      delete this.payload.content.buttons;
    }

    if (!this.payload.content.imageKey && !this.payload.content.fileKey && !this.payload.content.videoKey && !this.text && !this.markdown && !this.html && !this.buttons.length && !this.a2uiMessages)
    {
      return; // Nothing to send.
    }

    if (this.sendType === 'a2ui')
    {
      const a2uiPayload = {
        recvId: this.payload.recvId,
        recvType: this.payload.recvType,
        contentType: 'a2ui',
        content: { text: this.a2uiMessages },
        parentId: this.payload.parentId,
      };

      this.bot.logInfo('将发送 payload：\n', JSON.stringify(a2uiPayload, null, 2));
      const response = await this.bot.internal.sendMessage(a2uiPayload);
      if (response.code === 1 && response.data?.messageInfo?.msgId)
      {
        this.messageId = response.data.messageInfo.msgId;
        await this.addResult(response.data.messageInfo);
      }
      await reset.call(this);
      return;
    }

    if (!this.sendType)
    {
      this.sendType = 'text';
    }
    this.payload.contentType = this.sendType === 'html-webproxy' ? 'html' : this.sendType;

    if (this.sendType === 'text')
    {
      this.payload.content.text = this.text;
    } else if (this.sendType === 'markdown')
    {
      this.payload.content.text = this.markdown;
    } else if (this.sendType === 'html')
    {
      this.payload.content.text = wrapHtmlMessage(this.html);
    }

    if (this.atPayload.length > 0)
    {
      this.payload.content.at = this.atPayload;
    }

    if (this.buttons.length > 0)
    {
      this.payload.content.buttons = [this.buttons];
    }

    this.bot.logInfo('将发送 payload：\n', JSON.stringify(this.payload, null, 2));
    const useStream = this.bot.config.enableStream && (this.payload.contentType === 'text' || this.payload.contentType === 'markdown');

    const response = useStream
      ? await this.bot.internal.sendStreamMessage(this.payload)
      : await this.bot.internal.sendMessage(this.payload);

    if (response.code === 1 && response.data?.messageInfo?.msgId)
    {
      this.messageId = response.data.messageInfo.msgId;
      await this.addResult(response.data.messageInfo);
    }

    await reset.call(this);
  }

  async visit(element: h)
  {
    await _visit(this, element);
  }
}

async function _visit(context: any, element: h)
{
  const { type, attrs, children } = element;
  if (context.message)
  {
    context.message.push(element);
  }

  try
  {
    switch (type)
    {
      case 'text':
        if (context.sendType == undefined)
        {
          context.sendType = 'text';
        } else if (context.sendType === 'image')
        {
          setMixedTextMode(context, context.bot);
        }
        // 将 <br> 替换为换行符
        const content = element.attrs.content.replace(/<br>/g, '\n');
        context.text += context.sendType === "text" ? content : '';
        context.markdown += context.sendType === 'markdown' ? content : '';
        context.html += escapeHtmlText(content, context.insideAnchor === true).replace(/\n/g, '<br>');
        break;

      case 'img':
      case 'image':
        if (context.sendType == undefined)
        {
          context.sendType = 'image';
        } else if (context.sendType === 'text' || context.sendType === 'image')
        {
          setMixedTextMode(context, context.bot);
        }
        try
        {
          const uploadImage = await context.bot.internal.uploadImageKey(element.attrs.src ? element.attrs.src : element.attrs.url);
          const useHtmlMixedMedia = isHtmlMixedMedia(context.bot);
          const useHtmlWebProxyMixedMedia = isHtmlWebProxyMixedMedia(context.bot);
          const imageStyle = getMixedMediaImageStyle(context.bot);
          if (useHtmlWebProxyMixedMedia)
          {
            const previewUrl = context.bot.buildExternalMediaUrl(uploadImage.url);
            context.markdown += context.sendType === 'markdown' ? `\n![picture](${previewUrl})\n` : '';
            context.html += wrapBlockHtml(`${openHtmlLink(previewUrl)}<img src="${uploadImage.url}" alt="picture" style="${imageStyle}"></a>`);
          } else if (useHtmlMixedMedia)
          {
            context.markdown += context.sendType === 'markdown' ? `\n![picture](${uploadImage.url})\n` : '';
            context.html += wrapBlockHtml(`<img src="${uploadImage.url}" alt="picture" style="${imageStyle}">`);
          } else
          {
            context.markdown += context.sendType === 'markdown' ? `\n![picture](${uploadImage.url})\n` : '';
            context.html += wrapBlockHtml(`<img src="${uploadImage.url}" alt="picture" style="${imageStyle}">`);
          }
          if (context.sendType === 'image')
          {
            // 区分YunhuMessageEncoder和fragmentToPayload的上下文
            if (context.payload?.content)
            {
              context.payload.content.imageKey = uploadImage.key;
              context.payload.contentType = 'image';
            } else
            {
              context.imageKey = uploadImage.key;
            }
          }
        } catch (error)
        {
          const isSizeLimitError = error instanceof SizeLimitError;
          const errorMsg = isSizeLimitError ? '[图片大小超限]' : '[图片上传失败]';
          context.bot.loggerError(`${errorMsg}: ${error}`);
          context.markdown += context.sendType === 'markdown' ? `~~${errorMsg}~~ ` : '';
          context.html += `<span style ="color: red;">${errorMsg}</span>`;
          if (context.sendType === 'image')
          {
            context.sendType = 'text';
            context.text += errorMsg;
          }
        }
        break;

      case 'video':
        await context.flush();
        context.sendType = 'video';
        try
        {
          const uploadVideo = await context.bot.internal.uploadVideoKey(getFileSource(element.attrs));
          const videokey = uploadVideo.key;

          if (context.payload?.content)
          {
            context.payload.content.videoKey = videokey;
          } else
          {
            context.videoKey = videokey;
          }
          await context.flush();
        } catch (error)
        {
          const isSizeLimitError = error instanceof SizeLimitError;
          const errorMsg = isSizeLimitError ? '[视频大小超限]' : '[视频上传失败]';
          context.bot.loggerError(`${errorMsg}: ${error}`);
          context.sendType = 'text';
          context.text += errorMsg;
          await context.flush();
        }
        break;

      case 'audio':
        {
          const src = String(element.attrs.src || element.attrs.url || '');
          if (!src)
          {
            break;
          }

          await context.flush();

          context.sendType = 'a2ui';
          try
          {
            const audioUrl = await resolveAudioA2uiUrl(context.bot, src);
            const description = String(element.attrs.name || '');
            context.a2uiMessages = buildAudioA2uiJsonl({
              url: audioUrl,
              description,
            });
            await context.flush();
          } catch (error)
          {
            const isSizeLimitError = error instanceof SizeLimitError;
            const errorMsg = isSizeLimitError ? '[音频大小超限]' : '[音频上传失败]';
            context.bot.loggerError(`${errorMsg}: ${error}`);
            context.sendType = 'text';
            context.text += errorMsg;
            await context.flush();
          }
        }
        break;

      case 'at':
        if (context.sendType === 'image')
        {
          await context.flush();
        }
        if (context.sendType === undefined)
        {
          context.sendType = 'text';
        }
        const userId = attrs.id;
        if (!userId)
        {
          await context.render(children);
          return;
        }
        context.atPayload.push(userId);
        let userName = attrs.name;
        if (!userName)
        {
          try
          {
            const user = await context.bot.getUser(userId);
            userName = user.name;
          } catch (error)
          {
            context.bot.loggerWarn(`获取用户ID ${userId} 的信息失败，将回退到ID`, error);
            userName = userId;
          }
        }
        if (userName) userName = String(userName).trim();
        const atText = `@${userName}​ `;
        context.text += atText;
        context.markdown += atText;
        context.html += `<span>${atText}</span>`;
        break;

      case 'p':
        if (context.sendType == undefined)
        {
          context.sendType = 'text';
        } else if (context.sendType === 'image')
        {
          setMixedTextMode(context, context.bot);
        }
        context.html += '<p>';
        await context.render(children);
        context.html += '</p>';
        context.text += context.sendType === "text" ? "\n" : '';
        context.markdown += context.sendType === 'markdown' ? "\n" : '';
        break;

      case 'a':
        if (context.sendType == undefined)
        {
          context.sendType = 'text';
        } else if (context.sendType === 'image')
        {
          setMixedTextMode(context, context.bot);
        }
        context.text += context.sendType === "markdown" ? element.attrs.href + " " : '';
        context.markdown += context.sendType === 'markdown' ? `**[链接](${element.attrs.href})** ` : '';
        context.html += openHtmlLink(String(element.attrs.href || ''));
        const previousInsideAnchor = context.insideAnchor === true;
        context.insideAnchor = true;
        try
        {
          await context.render(children);
        } finally
        {
          context.insideAnchor = previousInsideAnchor;
        }
        context.html += '</a>';
        break;

      case 'file': {
        const src = getFileSource(element.attrs);
        if (!src)
        {
          break;
        }

        await context.flush();
        context.sendType = 'file';
        try
        {
          const requestedFileName = getFileName(element.attrs);
          const uploadFile = await context.bot.internal.uploadFileKey(src, requestedFileName);
          const filekey = uploadFile.key;
          const fileName = uploadFile.fileName || requestedFileName;
          if (context.payload?.content)
          {
            context.payload.content.fileKey = filekey;
            if (fileName) context.payload.content.fileName = fileName;
          } else
          {
            context.fileKey = filekey;
            context.fileName = fileName;
          }
        } catch (error)
        {
          const isSizeLimitError = error instanceof SizeLimitError;
          const errorMsg = isSizeLimitError ? '[文件大小超限]' : '[文件上传失败]';
          context.bot.loggerError(`${errorMsg}: ${error}`);
          context.sendType = 'text';
          context.text += errorMsg;
        }
        await context.flush();
        break;
      }

      case 'button': {
        let buttonLabel = '';
        const queue: h[] = [...children];
        while (queue.length > 0)
        {
          const element = queue.shift();
          if (element.type === 'text')
          {
            buttonLabel += element.attrs.content;
          } else if (element.children)
          {
            queue.unshift(...element.children);
          }
        }
        buttonLabel = buttonLabel.trim();

        if (!buttonLabel && typeof attrs.text === 'string')
        {
          buttonLabel = attrs.text;
        }

        const yunhuButton: Partial<Button> = {};
        switch (attrs.type)
        {

          case 'action':
            yunhuButton.actionType = 3; // 3: 点击汇报
            yunhuButton.value = attrs.text;
            if (!buttonLabel) buttonLabel = '确认点击';
            break;

          case 'link':
            yunhuButton.actionType = 1; // 1: 跳转URL
            yunhuButton.url = attrs.href;
            if (!buttonLabel) buttonLabel = '跳转链接';
            break;

          case 'input':
            yunhuButton.actionType = 2; // 2: 复制
            yunhuButton.value = attrs.text;
            if (!buttonLabel) buttonLabel = '复制';
            break;
          default:
            // Ignore unknown types
            break;
        }

        if (yunhuButton.actionType)
        {
          yunhuButton.text = buttonLabel;
          if (!context.buttons)
          {
            context.buttons = [];
          }
          context.buttons.push(yunhuButton as Button);
        }
        break;
      }

      case 'markdown':

      case 'yunhu:markdown':
        await context.flush();
        context.sendType = 'markdown';
        await context.render(children);
        await context.flush();
        break;

      case 'a2ui':

      case 'yunhu:a2ui':
        await context.flush();
        context.sendType = 'a2ui';
        context.a2uiMessages = getA2uiElementContent(element);
        await context.flush();
        break;

      case 'html':

      case 'yunhu:html':
        await context.flush();
        context.sendType = 'html';
        // HTML 元素的纯文本子节点应原样发送，不能再做 HTML 转义
        if (typeof attrs.content === 'string')
        {
          context.html += attrs.content;
        } else if (children.length > 0 && children.every(child => child.type === 'text'))
        {
          context.html += children.map(child => String(child.attrs.content || '')).join('');
        } else
        {
          await context.render(children);
        }
        await context.flush();
        break;

      case 'message':
        if (attrs.forward)
        {
          const forwardHtml = await renderForwardCard(context.bot, children);
          if (!forwardHtml)
          {
            break;
          }
          await context.flush();
          context.sendType = 'html';
          context.html += forwardHtml;
          await context.flush();
          break;
        } else if (!context.switch_message)
        {
          await context.render(children);
        }
        else
        {
          await context.flush();
          await context.render(children);
          await context.flush();
        }
        break;

      case 'figure': {
        const forwardHtml = await renderForwardCard(context.bot, children);
        if (!forwardHtml)
        {
          break;
        }
        await context.flush();
        context.sendType = 'html';
        context.html += forwardHtml;
        await context.flush();
        break;
      }

      case 'quote':
        if (context.payload)
        {
          context.payload.parentId = attrs.id;
        }
        await context.render(children);
        break;

      case 'author':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.markdown += context.sendType === 'markdown' ? `\n**${attrs.name}(${attrs.id})**\n` : '';
        context.html += `\n<strong>${attrs.name}</strong><sub>${attrs.id}</sub><br>`;
        await context.render(children);
        break;

      case 'h1':

      case 'h2':

      case 'h3':

      case 'h4':

      case 'h5':

      case 'h6':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        const level = parseInt(type.substring(1));
        context.markdown += context.sendType === 'markdown' ? `${'#'.repeat(level)} ` : '';
        context.html += `<${type}>`;
        await context.render(children);
        context.html += `</${type}>`;
        break;

      case 'pre':

      case 'i18n':
        await context.render(children);
        break;

      case 'strong':

      case 'b':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.markdown += context.sendType === 'markdown' ? '**' : '';
        context.html += '<b>';
        await context.render(children);
        context.markdown += context.sendType === 'markdown' ? '**' : '';
        context.html += '</b>';
        break;

      case 'i':

      case 'em':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.markdown += context.sendType === 'markdown' ? '*' : '';
        context.html += '<em>';
        await context.render(children);
        context.markdown += context.sendType === 'markdown' ? '*' : '';
        context.html += '</em>';
        break;

      case 'u':

      case 'ins':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.html += '<u>';
        await context.render(children);
        context.html += '</u>';
        break;

      case 's':

      case 'del':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.markdown += context.sendType === 'markdown' ? '~~' : '';
        context.html += '<del>';
        await context.render(children);
        context.markdown += context.sendType === 'markdown' ? '~~' : '';
        context.html += '</del>';
        break;

      case 'spl':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.html += '<details><summary>点击展开查看</summary>';
        await context.render(children);
        context.html += '</details>';
        break;

      case 'code':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.markdown += context.sendType === 'markdown' ? '`' : '';
        context.html += '<code>';
        await context.render(children);
        context.markdown += context.sendType === 'markdown' ? '`' : '';
        context.html += '</code>';
        break;

      case 'sup':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.html += '<sup>';
        await context.render(children);
        context.html += '</sup>';
        break;

      case 'sub':
        if (context.sendType == undefined || context.sendType === 'image' || context.sendType === 'text')
        {
          setMixedTextMode(context, context.bot);
        }
        context.html += '<sub>';
        await context.render(children);
        context.html += '</sub>';
        break;
      default:
        context.bot.loggerError(`未知消息元素类型: ${type}`, element);
        await context.render(children);
        break;
    }
  } catch (error)
  {
    context.bot.loggerError(error);
  }
}
