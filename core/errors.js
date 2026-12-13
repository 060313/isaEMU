'use strict';
// 错误码表 —— 三段编码：层(1 位) + 构件(2 位) + 原因(1 位)
// 对应《软件设计规格说明书》2.1（六）失败不静默：
// 每个失败必须带 稳定码值 + 可定位位置 + 可否重试。

const E = {
  // ---- 视图层 1xxx ----
  BAD_ARG:          { code: 1001, msg: '参数缺失或类型不符', retry: false },
  CONN_LOST:        { code: 1002, msg: '连接已断开', retry: true },
  TIMEOUT:          { code: 1003, msg: '请求超时', retry: true },

  // ---- 控制器层 2xxx ----
  UNKNOWN_OP:       { code: 2001, msg: '未注册的命令', retry: false },
  NO_SESSION:       { code: 2002, msg: '会话未登记或已过期', retry: true },
  SESSION_LIMIT:    { code: 2003, msg: '并发会话已达上限', retry: true },
  RATE_LIMIT:       { code: 2004, msg: '请求速率超过上限', retry: true },
  BAD_PARAM:        { code: 2005, msg: '参数校验失败', retry: false },
  VERSION_MISMATCH: { code: 2101, msg: '引擎版本与规范快照不匹配', retry: false },
  JOB_NOT_FOUND:    { code: 2201, msg: '作业不存在或已回收', retry: false },
  JOB_CANCELLED:    { code: 2202, msg: '作业已取消', retry: false },
  MODEL_DOWN:       { code: 2301, msg: '模型进程不可达', retry: true },
  FRAME_FAULT:      { code: 2302, msg: '帧级故障，连接已断开', retry: true },
  INTERNAL:         { code: 2401, msg: '控制器内部错误', retry: false },

  // ---- 模型层 3xxx ----
  ENCODING_CONFLICT:{ code: 3101, msg: '指令编码冲突', retry: false },
  SPEC_MISSING:     { code: 3102, msg: '规范缺项', retry: false },
  MASK_NO_OPCODE:   { code: 3103, msg: 'mask 未覆盖主操作码字段', retry: false },
  VAL_OUTSIDE_MASK: { code: 3104, msg: 'value 落在 mask 之外', retry: false },
  SPEC_LOCKED:      { code: 3105, msg: '已发布版本不可原地修改', retry: false },
  SELFCHECK_DIFF:   { code: 3106, msg: '规范自检与参照结果存在差异', retry: false },
  EXT_UNDEFINED:    { code: 3107, msg: '扩展定义缺失', retry: false },

  FILE_NOT_FOUND:   { code: 3201, msg: '源文件不存在', retry: false },
  ASM_FAILED:       { code: 3202, msg: '汇编失败', retry: false },
  SAVE_CONFLICT:    { code: 3203, msg: '文件已被他处修改', retry: true },
  LINK_FAILED:      { code: 3204, msg: '链接失败', retry: false },
  LAYOUT_INVALID:   { code: 3205, msg: '映像布局非法', retry: false },

  TOOL_UNAVAILABLE: { code: 3301, msg: '外部工具不可用', retry: false },
  TOOL_DEGRADED:    { code: 3303, msg: '反汇编工具不可达，已降级为十六进制视图', retry: true },

  TRACE_NOT_FOUND:  { code: 3401, msg: '轨迹不存在', retry: false },
  TRACE_EMPTY:      { code: 3402, msg: '轨迹为空', retry: false },
  TRACE_TRUNCATED:  { code: 3403, msg: '轨迹已被裁剪，目标区段不可读', retry: false },
  RV_UNDEF:         { code: 3404, msg: '未定义编码', retry: false },
  MEM_OOB:          { code: 3405, msg: '访存越界', retry: false },
  STEP_LIMIT:       { code: 3406, msg: '达到指令上限', retry: false },
  BP_INVALID:       { code: 3407, msg: '断点地址非法', retry: false },
  DIFF_STALE:       { code: 3408, msg: '分歧记录已失效，请重新比对', retry: true },
  NO_IMAGE:         { code: 3409, msg: '尚未装载程序', retry: false },
};

class EmuError extends Error {
  constructor(spec, location, detail) {
    let s;
    if (typeof spec === 'number') s = BY_CODE[spec] || { code: spec, msg: '未登记的错误码', retry: false };
    else if (typeof spec === 'string') s = E[spec] || { code: 0, msg: spec, retry: false };
    else s = spec || { code: 0, msg: '未知错误', retry: false };
    super(s.msg + (detail ? '：' + detail : ''));
    this.name = 'EmuError';
    this.code = s.code;
    this.message = s.msg;
    this.detail = detail || '';
    this.location = location || { component: 'unknown' };
    this.retryable = !!s.retry;
  }
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      detail: this.detail,
      location: this.location,
      retryable: this.retryable,
    };
  }
}

// 视图侧的错误码翻译表：界面只翻文案，不判断业务
const BY_CODE = Object.fromEntries(Object.values(E).map((v) => [v.code, v]));

const TEXT = {
  1001: '界面参数不完整', 1002: '连接已断开，正在重连', 1003: '请求超时，可重试',
  2001: '该命令未在网关注册', 2002: '会话已过期，请重新进入工作区',
  2003: '并发会话已达上限，请关闭其他窗口', 2004: '操作过于频繁',
  2005: '参数不合法', 2101: '引擎版本与规范快照不匹配，需重新发布',
  2201: '作业已结束或不存在', 2202: '作业已取消', 2301: '内核不可达',
  2302: '协议帧损坏', 2401: '控制器内部错误',
  3101: '指令编码与已有条目冲突', 3102: '规范缺少必需项', 3103: 'mask 必须覆盖主操作码字段',
  3104: 'value 含 mask 之外的位', 3105: '已发布版本不可修改，请基于它新建草稿',
  3106: '自检轨迹与参照不一致', 3107: '所引用的扩展未定义',
  3201: '文件不存在', 3202: '汇编未通过', 3203: '文件已被他处修改',
  3204: '链接未通过', 3205: '映像布局不合法',
  3301: '所需外部工具未安装', 3303: '反汇编工具不可达，已降级为十六进制',
  3401: '轨迹不存在', 3402: '轨迹为空', 3403: '轨迹已被裁剪，该区段不可读',
  3404: '未定义编码', 3405: '访存越界', 3406: '达到指令上限',
  3407: '断点地址不合法', 3408: '分歧记录已失效，请重新比对', 3409: '尚未装载程序',
};

module.exports = { E, BY_CODE, EmuError, TEXT };
