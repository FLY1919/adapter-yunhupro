import { Dict, HTTP } from "koishi";

interface Medal
{
  id: number;
  name: string;
  desc: string;
  imageUrl: string;
  sort: number;
}

interface User
{
  userId: string;
  nickname: string;
  avatarUrl: string;
  registerTime: number;
  registerTimeText: string;
  onLineDay: number;
  continuousOnLineDay: number;
  medals: Medal[];
  isVip: number;
}

export interface UserInfoResponse
{
  code: number;
  data: {
    user: User;
  };
  msg: string;
}

export interface BotInfo
{
  botId: string;
  nickname: string;
  avatarUrl: string;
  introduction: string;
  isStop: number;
  isBanned: boolean;
  banEndTime: number;
  banReason: string;
}

export interface BotInfoResponse
{
  code: number;
  data: BotInfo;
  msg: string;
}

export interface BotGroup
{
  groupId: string;
  name: string;
  avatarUrl: string;
}

export interface BotGroupsData
{
  list: BotGroup[];
  total: number;
  page: number;
  size: number;
}

export interface BotGroupsResponse
{
  code: number;
  data: BotGroupsData;
  msg: string;
}

export interface GroupPermissions
{
  allowEditGroupInfo: number;
  allowGagMember: number;
  allowRemoveMember: number;
  allowGroupTagManage: number;
  allowGetGroupMembers: number;
}

export interface GroupInfoData
{
  groupId: string;
  name: string;
  avatarUrl: string;
  introduction: string;
  headcount: number;
  msgTypeLimit: string;
  isBanned: boolean;
  banEndTime: number;
  banReason: string;
  permissions: GroupPermissions;
}

export interface GroupInfo
{
  code: number;
  data: GroupInfoData;
  msg: string;
}

export type GroupMemberLevel = 'owner' | 'admin' | 'member';

export interface GroupMemberInfo
{
  userId: string;
  nickname: string;
  groupNickname: string;
  avatarUrl: string;
  userLevel: GroupMemberLevel;
}

export interface GroupMembersData
{
  list: GroupMemberInfo[];
  total: number;
  page: number;
  size: number;
}

export interface GroupMembersResponse
{
  code: number;
  data: GroupMembersData;
  msg: string;
}

export interface YunhuMessage
{
  recvId: string;
  recvType: 'user' | 'group';
  contentType: 'text' | 'image' | 'video' | 'file' | 'markdown' | 'html' | 'a2ui';
  content: {
    text?: string;      // for text/markdown/html/a2ui
    imageKey?: string;  // for image
    fileName?: string;  // for file
    fileKey?: string;   // for file
    videoKey?: string;   // for video
    // 其他类型的 content 字段
  };
  parentId?: string; // 回复消息ID
}

export interface Message
{
  msgId: string;
  parentId?: string;
  sendTime: number; // 毫秒级时间戳
  chatId: string;
  chatType: 'group' | 'bot';
  contentType: 'text' | 'image' | 'markdown' | 'file' | 'form' | 'tip' | 'video' | 'audio' | 'html' | 'post' | 'expression' | 'live_video' | 'live_audio' | 'live_share' | 'live_end' | 'live_start' | 'live_pause' | 'live_resume' | 'live_stop' | 'live_seek' | 'live_seek_end' | 'live_seek_start' | 'live_seek_pause' | 'live_seek_resume' | 'live_seek_stop' | 'live_seek_end_pause' | 'live_seek_end_resume';
  content: Content;
  commandId?: number;
  commandName?: string;
}

export interface Content
{
  text?: string;          // contentType 为 text 或 markdown 时使用
  imageUrl?: string;      // contentType 为 image 时使用（替换 imageKey）
  fileKey?: string;       // contentType 为 file 时使用
  fileName?: string;      // contentType 为 file 时使用
  fileSize?: number;      // contentType 为 file 时使用
  fileUrl?: string;      // contentType 为 file 时使用
  videoUrl?: string;      // contentType 为 video 时使用
  videoDuration?: number; // contentType 为 video 时使用
  audioUrl?: string;      // contentType 为 audio 时使用
  audioDuration?: number; // contentType 为 audio 时使用
  buttons?: Button[];     // 所有类型都可能有
  at?: string[];          // @的用户ID数组
  parentId?: string;      // 回复消息的 ID
  parent?: string;        // 回复消息的
  parentImgName?: string; // 回复消息的图片名称
  parentVideoUrl?: string; // 回复消息的视频链接
  parentFileName?: string; // 回复消息的文件名称
  // 以下为图像类型特有的可选属性
  imageName?: string;     // 对应 JSON 中的 imageName
  etag?: string;          // 对应 JSON 中的 etag
  imageWidth?: number;    // 对应 JSON 中的 imageWidth
  imageHeight?: number;   // 对应 JSON 中的 imageHeight
  formJson?: Dict<any>;   // contentType 为 form 时使用
}

export interface Button
{
  text: string;
  actionType: 1 | 2 | 3;
  url?: string;
  value?: string;
}

export interface YunhuEvent
{
  version: string;
  header: {
    eventId: string;
    eventTime: number;
    eventType: string;
  };
  event: Event; // 根据事件类型定义更详细的结构
}

export interface Sender
{
  senderId: string;
  senderType: 'user';
  senderUserLevel: 'owner' | 'administrator' | 'member' | 'unknown';
  senderNickname: string;
  senderAvatarUrl: string;
}

// 基础消息事件
export interface MessageEvent
{
  sender: Sender;
  message: Message;
  chat: Chat;
}

// 加群事件
export interface GroupMemberJoinedEvent
{
  time: number;
  chatId: string;
  chatType: 'group';
  userId: string;
  nickname: string;
  avatarUrl: string;
}

// 退群事件
export interface GroupMemberLeavedEvent
{
  time: number;
  chatId: string;
  chatType: 'group';
  userId: string;
  nickname: string;
  avatarUrl: string;
}

// 快捷菜单事件
export interface BotShortcutMenuEvent
{
  botId: string;
  menuId: string;
  menuType: number;
  menuAction: number;
  chatId: string;
  chatType: 'group' | 'bot';
  senderType: 'user';
  senderId: string;
  sendTime: number;
}

// 内联按钮事件
export interface ButtonReportInlineEvent
{
  botId: string;
  msgId: string;
  chatId: string;
  chatType: 'group' | 'bot';
  senderId: string;
  senderType: 'user';
  buttonId: string;
}

// 机器人关注/取消关注事件
export interface BotStatusEvent
{
  time: number;
  chatId: string;
  chatType: 'bot';
  userId: string;
  nickname: string;
  avatarUrl: string;
}

// 联合类型，表示所有可能的事件
export type Event = MessageEvent | GroupMemberJoinedEvent | GroupMemberLeavedEvent | BotShortcutMenuEvent | ButtonReportInlineEvent | BotStatusEvent;

export interface Chat
{
  chatId: string;
  chatType: 'bot' | 'group';
}

export interface YunhuResponse
{
  code: number;
  msg: string;
  data?: any;
}

export interface Internal
{
  token: string;
  endpoint: string;
}

// YunhuBot 接口定义类型
export type FormatType = 'text' | 'markdown' | 'html';

export type ResourceType = 'image' | 'video' | 'file';

export interface ResourceResult
{
  buffer: Buffer;
  fileName: string;
  type: string;
}

export interface UploaderOptions
{
  http: HTTP;
  token: string;
  apiendpoint: string;
  resourceType: ResourceType;
  maxSize: number;
}

export interface Message
{
  msgId: string;
  parentId?: string;
  senderId: string;
  senderType: string;
  senderNickname: string;
  contentType: Message['contentType'];
  content: Content;
  sendTime: number;
  commandName?: string;
  commandId?: number;
}

interface ResponseData
{
  list: Message[];
  total: number;
}

export interface ApiResponse
{
  code: number;
  data: ResponseData;
  msg: string;
}
// 自定义错误类型，用于表示文件大小超限
export class SizeLimitError extends Error
{
  constructor(message: string)
  {
    super(message);
    this.name = 'SizeLimitError';
  }
}

// 群组角色类型定义
export interface GuildRole
{
  id: string;
  name: string;
}

// 群标签类型定义
export interface GuildTag
{
  tag: string;
  desc?: string;
  color?: string;
  sort?: number;
}
