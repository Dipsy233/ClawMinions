import type { IconName } from '../components/Icons';

export interface ToolPresentation {
  label: string;
  icon: IconName;
  isShell?: boolean;
  isFileEdit?: boolean;
}

export function classifyTool(rawName?: string): ToolPresentation {
  const name = (rawName || '').replace(/^(?:workspace|org)\./, '').toLowerCase();
  if (name === 'shell') return { label: '执行命令', icon: 'terminal', isShell: true };
  if (name === 'read') return { label: '读取文件', icon: 'file' };
  if (name === 'write') return { label: '写入文件', icon: 'edit', isFileEdit: true };
  if (name === 'edit') return { label: '编辑文件', icon: 'edit', isFileEdit: true };
  if (name === 'search') return { label: '搜索代码', icon: 'search' };
  if (name === 'ls' || name === 'list') return { label: '浏览目录', icon: 'folder' };
  if (name === 'spawn' || name === 'spawn_team') return { label: '组建团队', icon: 'group' };
  if (name === 'send') return { label: '发送消息', icon: 'chat' };
  if (name === 'wait') return { label: '等待协同', icon: 'clock' };
  if (name === 'configure' || name === 'connect' || name === 'retire' || name === 'members') {
    return { label: '组织调度', icon: 'sliders' };
  }
  if (name === 'snapshot' || name === 'diff' || name === 'restore') {
    return { label: '工作区快照', icon: 'history' };
  }
  if (name === 'skill' || name === 'load' || name === 'activate_tools' || name === 'cap.activate') {
    return { label: '加载能力', icon: 'sparkles' };
  }
  return { label: rawName || '调用工具', icon: 'sliders' };
}
