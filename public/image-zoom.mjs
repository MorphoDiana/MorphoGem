import {tr} from './i18n.mjs';

// Image URLs belong to the project cache. The viewer owns only its dialog and listeners.
export function openImageZoom(items, index = 0, options = {}) {
  const background = typeof options === 'string' ? options : options?.background;
  const versions = (options?.versions ?? []).map(version => ({
    ...version, items: version.items.filter(item => item?.url)
  }));
  function useVersion(version) {
    const current = items[index];
    items = version.items;
    const exact = items.findIndex(item => item.url === current?.url && item.label === current.label);
    const match = exact >= 0 ? exact : items.findIndex(item => current?.label && item.label === current.label);
    index = match >= 0 ? match : Math.max(0, Math.min(index, items.length - 1));
  }
  const selected = versions.find(v => v.items.length && v.id === options.selectedId)
    ?? versions.find(v => v.items.length);
  if (selected) useVersion(selected);
  if (!items[index]?.url) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'image-zoom';
  dialog.setAttribute('aria-label', tr('单图检视', 'Image inspector'));
  dialog.innerHTML = `
    <header><strong></strong><span></span></header>
    <div class="image-zoom-stage"><img draggable="false"><p hidden></p></div>
    <footer><small></small><output></output></footer>`;
  const stage = dialog.querySelector('.image-zoom-stage');
  const img = stage.querySelector('img');
  const error = stage.querySelector('p');
  const header = dialog.querySelector('header');
  const footer = dialog.querySelector('footer');
  const output = footer.querySelector('output');
  footer.querySelector('small').textContent = tr('滚轮缩放 · 拖动平移 · 双击切换适应/原图', 'Scroll to zoom · Drag to pan · Double-click for fit/actual size');
  error.textContent = tr('图片加载失败', 'Image could not be loaded');
  const backgrounds = ['checker', 'black', 'white', 'magenta'];
  stage.dataset.bg = backgrounds.includes(background) ? background : 'checker';
  let scale = 1, x = 0, y = 0, drag = null, fitted = true;
  const fitScale = () => Math.min(stage.clientWidth / img.naturalWidth, stage.clientHeight / img.naturalHeight);
  function draw() {
    if (!img.naturalWidth) return;
    const limitX = Math.max(0, (img.naturalWidth * scale - stage.clientWidth) / 2);
    const limitY = Math.max(0, (img.naturalHeight * scale - stage.clientHeight) / 2);
    x = Math.max(-limitX, Math.min(limitX, x));
    y = Math.max(-limitY, Math.min(limitY, y));
    img.style.transform = `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${scale})`;
    output.textContent = `${Math.round(scale * 1000) / 10}%`;
    stage.classList.toggle('pannable', limitX > 0 || limitY > 0);
  }
  function zoom(next, anchorX = 0, anchorY = 0) {
    if (!img.naturalWidth) return;
    fitted = next == null;
    const fit = fitScale();
    const value = fitted ? fit : Math.max(Math.min(fit, 0.1), Math.min(Math.max(16, fit * 4), next));
    x = anchorX + (x - anchorX) * value / scale;
    y = anchorY + (y - anchorY) * value / scale;
    scale = value;
    draw();
  }
  function show(offset) {
    index = (index + offset + items.length) % items.length;
    const item = items[index];
    previous.style.display = next.style.display = items.length > 1 ? '' : 'none';
    drag = null;
    img.hidden = true;
    error.hidden = true;
    output.textContent = '';
    img.alt = item.label || '';
    header.querySelector('strong').textContent = img.alt;
    header.querySelector('span').textContent = `${index + 1} / ${items.length}`;
    img.src = item.url;
  }
  img.onload = () => {
    img.hidden = false;
    header.querySelector('span').textContent += `  ·  ${img.naturalWidth} × ${img.naturalHeight}`;
    zoom(null);
  };
  img.onerror = () => { error.hidden = false; };
  function button(parent, text, title, action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ng-btn';
    btn.textContent = text;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.onclick = action;
    parent.append(btn);
    return btn;
  }
  const previous = button(header, '←', tr('上一张', 'Previous'), () => show(-1));
  const next = button(header, '→', tr('下一张', 'Next'), () => show(1));
  if (selected) {
    const picker = document.createElement('select');
    picker.className = 'ng-btn';
    picker.title = tr('切换版本', 'Switch version');
    picker.setAttribute('aria-label', picker.title);
    let best = null;
    for (const version of versions) {
      const option = document.createElement('option');
      option.value = version.id;
      option.disabled = !version.items.length;
      option.selected = version === selected;
      option.textContent = option.disabled ? `${version.title} · ${tr('无图片', 'No images')}` :
        `${version.title}${Number.isFinite(version.score) ? ` · ${version.score}` : ''}`;
      picker.append(option);
      if (!option.disabled && Number.isFinite(version.score) && (!best || version.score >= best.score)) {
        best = version;
      }
    }
    function switchVersion(version) {
      if (!version?.items.length) return;
      picker.selectedIndex = versions.indexOf(version);
      useVersion(version);
      show(0);
    }
    picker.onchange = () => switchVersion(versions[picker.selectedIndex]);
    header.insertBefore(picker, previous);
    if (best) {
      const text = `${tr('综合最高分', 'Best overall')} · ${best.title} (${best.score})`;
      const shortcut = button(header, text, text, () => switchVersion(best));
      header.insertBefore(shortcut, previous);
    }
  }
  const close = button(header, '×', tr('关闭 (Esc)', 'Close (Esc)'), () => dialog.close());
  if (selected) close.autofocus = true;
  button(footer, '−', tr('缩小', 'Zoom out'), () => zoom(scale / 1.25));
  button(footer, '+', tr('放大', 'Zoom in'), () => zoom(scale * 1.25));
  button(footer, '1:1', tr('原始像素', 'Actual pixels'), () => zoom(1));
  button(footer, tr('适应窗口', 'Fit'), tr('适应窗口', 'Fit to window'), () => zoom(null));
  button(footer, tr('底色', 'Backdrop'), tr('切换底色', 'Cycle backdrop'), () => {
    stage.dataset.bg = backgrounds[(backgrounds.indexOf(stage.dataset.bg) + 1) % backgrounds.length];
  });
  stage.onwheel = ev => {
    ev.preventDefault();
    const rect = stage.getBoundingClientRect();
    zoom(scale * (ev.deltaY < 0 ? 1.2 : 1 / 1.2), ev.clientX - rect.left - rect.width / 2, ev.clientY - rect.top - rect.height / 2);
  };
  stage.ondblclick = () => zoom(fitted ? 1 : null);
  stage.onpointerdown = ev => {
    if (ev.button !== 0 || drag) return;
    stage.setPointerCapture(ev.pointerId);
    drag = {id: ev.pointerId, dx: ev.clientX - x, dy: ev.clientY - y};
  };
  stage.onpointermove = ev => {
    if (drag?.id !== ev.pointerId) return;
    x = ev.clientX - drag.dx;
    y = ev.clientY - drag.dy;
    draw();
  };
  stage.onlostpointercapture = () => { drag = null; };
  dialog.onkeydown = ev => {
    ev.stopPropagation();
    if (ev.target.tagName === 'SELECT' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      if (items.length > 1) show(ev.key === 'ArrowRight' ? 1 : -1);
    } else if (ev.key === '+' || ev.key === '=') zoom(scale * 1.25);
    else if (ev.key === '-') zoom(scale / 1.25);
    else if (ev.key === '0') zoom(null);
    else return;
    ev.preventDefault();
  };
  const observer = new ResizeObserver(() => fitted ? zoom(null) : draw());
  dialog.onclose = () => {
    observer.disconnect();
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
  observer.observe(stage);
  show(0);
}
