import {tr} from './i18n.mjs';

// Y-up studio coordinates. Keep the key and fill on opposite sides of the model.
export function lightDirection(azimuth, elevation) {
  const a = azimuth * Math.PI / 180, e = elevation * Math.PI / 180;
  return [Math.sin(a)*Math.cos(e), Math.sin(e), Math.cos(a)*Math.cos(e)];
}

export function mountStudioLight(host, canvas, key, fill, redraw = () => {}) {
  const defaults = [key.position.clone(), fill.position.clone()];
  const initial = [Math.round(Math.atan2(defaults[0].x,defaults[0].z)*180/Math.PI),
    Math.round(Math.asin(defaults[0].y/defaults[0].length())*180/Math.PI)];
  host.classList.add('pmp-light-ctrl');
  const hint = tr('Shift + 左键拖动视口旋转灯光','Shift + drag in the viewport to rotate lighting');
  host.title = hint;
  const sliders = initial.map((value,i) => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'range';
    input.min = i ? '-90' : '0';
    input.max = i ? '90' : '360';
    input.value = value;
    input.id = `${host.id}${i ? 'Elevation' : 'Slider'}`;
    label.append(i ? tr('俯仰','Elevation') : tr('💡 水平','💡 Azimuth'), input, document.createElement('output'));
    host.append(label);
    input.oninput = () => update();
    return input;
  });
  function update(reset = false) {
    const [a,e] = sliders.map((slider,i) => {
      if (reset) slider.value = initial[i];
      slider.nextElementSibling.value = `${slider.value}°`;
      return Number(slider.value);
    });
    if (reset) {
      key.position.copy(defaults[0]);
      fill.position.copy(defaults[1]);
    } else {
      key.position.set(...lightDirection(a,e));
      fill.position.set(...lightDirection(a+180, e*0.7));
    }
    redraw();
  }
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'pmp-tool-btn';
  reset.textContent = tr('复位光向','Reset light');
  reset.onclick = () => update(true);
  host.append(reset);
  update(true);

  // Capture before OrbitControls and part picking. Normal drags remain untouched.
  let drag;
  canvas.addEventListener('pointerdown', event => {
    if (!event.shiftKey || event.button !== 0 || !event.isPrimary || host.hidden) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    drag = {id:event.pointerId,x:event.clientX,y:event.clientY,a:+sliders[0].value,e:+sliders[1].value};
  },true);
  canvas.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    event.stopImmediatePropagation();
    sliders[0].value = ((drag.a + Math.round((event.clientX-drag.x)*0.6)) % 360 + 360) % 360;
    sliders[1].value = drag.e - Math.round((event.clientY-drag.y)*0.6);
    update();
  },true);
  for (const type of ['pointerup','pointercancel','lostpointercapture']) canvas.addEventListener(type,event => {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    event.stopImmediatePropagation();
  },true);
}
