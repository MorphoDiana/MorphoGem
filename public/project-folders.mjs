import {tr} from './i18n.mjs';

function element(tag, text, cls) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

export function initProjectFolders(desktop, select) {
  const dialog = element('dialog', '', 'studio-dialog project-folders');
  dialog.id = 'projectFoldersDialog';
  const head = element('div', '', 'dialog-top');
  const title = element('h2');
  title.id = 'projectFoldersTitle';
  dialog.setAttribute('aria-labelledby', title.id);
  const close = element('button', '×');
  close.onclick = () => dialog.close();
  head.append(title, close);
  const help = element('p', '', 'small-note');
  const list = element('div', '', 'project-folder-list');
  const status = element('div', '', 'small-note');
  status.setAttribute('role', 'status');
  const actions = element('div', '', 'dialog-actions');
  const add = element('button', '', 'ng-btn primary');
  add.id = 'addProjectFolders';
  add.onclick = () => act('add');
  actions.append(status, add);
  dialog.append(head, help, list, actions);
  document.body.append(dialog);
  dialog.onkeydown = e => e.stopPropagation();
  dialog.oncancel = e => { if (list.inert) e.preventDefault(); };

  async function act(action, item) {
    if (list.inert) return;
    if (action === 'remove' && !confirm(tr(
      `从列表移除「${item.path}」？磁盘上的工程和任务记录都会保留。`,
      `Remove “${item.path}” from this list? Projects and task history stay on disk.`))) return;
    list.inert = add.disabled = close.disabled = true;
    status.className = 'small-note';
    status.textContent = action === 'select' ? tr('正在保存并切换…', 'Saving and switching…') : tr('处理中…', 'Working…');
    try {
      const result = action === 'select' ? await select(item.id) : await desktop.projectLibrary(action, item?.id);
      if (result.switched) return;
      status.textContent = '';
      if (result.cancelled) return;
      render(result.state);
      if (action === 'add') {
        status.textContent = result.added
          ? tr(`已添加 ${result.added} 个目录。点击「切换」开始使用。`, `Added ${result.added}. Select Switch to use a folder.`)
          : tr('所选目录已在列表中。', 'Already in the list.');
        if (result.added) list.scrollTop = list.scrollHeight;
      } else if (action === 'remove') status.textContent = tr('已从列表移除，工程仍保留在磁盘上。', 'Removed from the list. Files are unchanged.');
    } catch (error) {
      status.classList.add('error');
      status.textContent = String(error.message).replace(/^Error invoking remote method '[^']+': Error: /, '');
    } finally {
      list.inert = add.disabled = close.disabled = false;
    }
  }

  function render({items, activeId, readOnly, temporaryDefault}) {
    list.replaceChildren();
    help.textContent = readOnly
      ? tr('MORPHOGEM_PROJECTS_ROOT 已指定工程目录。', 'MORPHOGEM_PROJECTS_ROOT controls the project folder.')
      : tr('新工程和最近项目使用当前目录。切换会保存工程并重新加载工作台，请先复制未发送的消息。外部 MCP 连接将断开。原文件不会被移动或删除。',
          'New and recent projects use the active folder. Switching saves the project, reloads the workbench and disconnects external MCP. Copy unsent messages first. Files stay in place.');
    add.hidden = readOnly;
    for (const item of items) {
      const current = item.id === activeId;
      const row = element('div', '', 'recent-proj-row' + (current ? ' current' : ''));
      const info = element('div', '', 'project-folder-info');
      const label = item.path.split(/[\\/]/).at(-1) || item.path;
      const name = element('strong', label);
      if (item.isDefault && !readOnly) name.append(element('span', tr('默认', 'Default')));
      if (item.unavailable) name.append(element('span', tr('不可用', 'Unavailable'), 'error'));
      info.append(name, element('div', item.path, 'small-note'));
      row.append(info);
      if (current) {
        if (temporaryDefault) {
          row.append(element('span', tr('临时使用', 'Temporary'), 'project-folder-active'));
          const keep = element('button', tr('改用默认目录', 'Keep Default'), 'ng-btn');
          keep.onclick = () => act('select', item);
          row.append(keep);
        } else {
          row.append(element('span', tr('当前目录', 'Active'), 'project-folder-active'));
        }
      } else {
        if (!item.isDefault) {
          const remove = element('button', tr('移除', 'Remove'), 'ng-btn danger');
          remove.onclick = () => act('remove', item);
          row.append(remove);
        }
        const use = element('button', item.unavailable ? tr('重试切换', 'Retry') : tr('切换', 'Switch'), 'ng-btn primary');
        use.onclick = () => act('select', item);
        row.append(use);
      }
      list.append(row);
    }
  }

  async function open() {
    if (dialog.open) return;
    if (document.querySelector('dialog.ai-config[open]')) return;
    title.textContent = tr('工程目录', 'Project Folders');
    close.setAttribute('aria-label', tr('关闭', 'Close'));
    add.textContent = tr('＋ 添加目录…', '+ Add Folders…');
    status.textContent = '';
    render((await desktop.getState()).projectLibraries);
    dialog.showModal();
  }
  for (const btn of document.querySelectorAll('[data-project-folders]')) {
    btn.hidden = false;
    btn.onclick = open;
  }
  desktop.onManageProjects(open);
}
