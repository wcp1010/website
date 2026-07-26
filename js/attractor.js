/* =====================================================================
   The home-page ornament: the sine-cosine attractor

       x' = sin(x² − y² + a)      y' = cos(2xy + b)

   A port of the native Metal renderer (pretty thing / native/attractor.swift)
   to WebGL2, with every control frozen: 5000 orbits, 256 iterations, no skip,
   crisp anti-aliasing, a 4096² accumulation grid, dot deposits, a line seed
   cloud, neutral iteration balance, S-curve contrast, and a one-frame trail
   (so each frame is a complete redraw). The ink colour walks the hue wheel;
   the background stop of the gradient is the page's own paper colour, so the
   square plate has no edge and the drawing simply sits on the page.

   Metal's compute kernels and atomics become: additive point splats into a
   half-float framebuffer, with orbit state advanced by transform feedback in
   chunks. Per frame that is 31 draw calls, ~11M map steps, ~1.3M deposits.
   ===================================================================== */
'use strict';

(function () {
  const canvas = document.getElementById('attractor');
  if (!canvas) return;

  const CFG = {
    points: 5000,        // orbits per frame
    steps: 256,          // iterations per orbit
    skip: 0,             // deposit from the very first iteration
    chunk: 16,           // iterations per pass (steps/chunk passes per frame)
    res: 4096,           // accumulation resolution
    viewR: 1.05,         // half-width of the view, in map units
    gamma: 0.5,
    exposureK: 0.06,     // matches tuneExposure() in the native app
    wanderRate: 0.002,   // (a,b) drift per 60Hz frame — how fast the shape morphs
    hueSeconds: 60,      // one trip around the colour wheel
    // The handle on the masthead rule scales both of those together, so their
    // ratio stays as tuned. Centre of the line is a quarter speed; each end is
    // speedSpan away from it, so the whole range is 1/32x .. 2x of the rates
    // above. Halving speedCentre shifts the entire range down with it.
    speedCentre: 0.25,
    speedSpan: 8,
    sat: 0.55,           // s/l of --accent, so every hue reads as site ink
    light: 0.32,
    hue0: 6.7,           // start on the oxblood itself
    // The app nudges its midtone 38% toward green — that is where its
    // cream/teal/navy signature comes from. With a *cycling* hue that pairs
    // e.g. red ink with a yellow haze, so keep the nudge slight and let each
    // hue read as one family: pale tint -> deep ink.
    hueNudge: 0.14
  };
  // still frame for reduced-motion: more orbits instead of animation
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (still) CFG.points *= 8;

  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false,
    preserveDrawingBuffer: false, powerPreference: 'high-performance'
  });
  if (!gl) return;   // no WebGL2: the slot just stays paper-coloured

  // ---- colour: port of buildLUT() from the drawing machine ----------------
  const paper = (() => {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    const m = /^#?([\da-f]{6})$/i.exec(v);
    if (!m) return [252, 251, 247];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  })();

  const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

  function hsl2rgb(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r, g, b;
    if (h < 60) [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
  }
  const lerpHue = (h, t, f) => (h + (((t - h + 540) % 360) - 180) * f + 360) % 360;

  // paper -> green-nudged midtone -> deepened ink, as a 256x1 gradient
  const lutBytes = new Uint8Array(256 * 4);
  function buildLUT(hue) {
    const s = CFG.sat, l = CFG.light;
    const mid = hsl2rgb(lerpHue(hue, 155, CFG.hueNudge), Math.min(1, s * 0.9 + 0.06), Math.min(0.66, l + 0.24));
    const top = hsl2rgb(hue, Math.min(1, s + 0.05), Math.max(0.11, l * 0.72));
    const stops = [[0, paper], [0.06, mix3(paper, mid, 0.22)], [0.28, mix3(paper, mid, 0.6)], [0.6, mid], [1, top]];
    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      let c = stops[stops.length - 1][1];
      for (let k = 1; k < stops.length; k++) {
        if (t <= stops[k][0]) {
          c = mix3(stops[k - 1][1], stops[k][1], (t - stops[k - 1][0]) / (stops[k][0] - stops[k - 1][0]));
          break;
        }
      }
      lutBytes[i * 4] = c[0]; lutBytes[i * 4 + 1] = c[1]; lutBytes[i * 4 + 2] = c[2]; lutBytes[i * 4 + 3] = 255;
    }
    return lutBytes;
  }

  // ---- shaders ------------------------------------------------------------
  const MAP = `
  vec2 step1(vec2 z, vec2 ab) {
    return vec2(sin(z.x * z.x - z.y * z.y + ab.x), cos(2.0 * z.x * z.y + ab.y));
  }`;

  // One instance per iteration of the chunk: instance i lands on the (i+1)-th
  // image of the incoming state. Balance is neutral, so every deposit carries
  // the same weight and the fragment shader just adds a constant.
  const SPLAT_VS = `#version 300 es
  layout(location = 0) in vec2 aState;
  uniform vec2 uAB;
  uniform float uInvR;
  ${MAP}
  void main() {
    vec2 z = aState;
    int n = gl_InstanceID + 1;
    for (int i = 0; i < n; i++) z = step1(z, uAB);
    gl_Position = vec4(z * uInvR, 0.0, 1.0);
    gl_PointSize = 1.0;   // crisp: exactly one pixel, no soft falloff
  }`;
  const SPLAT_FS = `#version 300 es
  precision highp float;
  uniform float uDeposit;
  out vec4 o;
  void main() { o = vec4(uDeposit); }`;

  const STEP_VS = `#version 300 es
  layout(location = 0) in vec2 aState;
  uniform vec2 uAB;
  out vec2 vState;
  ${MAP}
  void main() {
    vec2 z = aState;
    for (int i = 0; i < ${CFG.chunk}; i++) z = step1(z, uAB);
    vState = z;
  }`;
  const STEP_FS = `#version 300 es
  precision highp float;
  out vec4 o;
  void main() { o = vec4(0.0); }`;

  const TONE_VS = `#version 300 es
  out vec2 vUV;
  void main() {
    vec2 p = vec2(gl_VertexID == 2 ? 3.0 : -1.0, gl_VertexID == 1 ? 3.0 : -1.0);
    vUV = (p + 1.0) * 0.5;
    gl_Position = vec4(p, 0.0, 1.0);
  }`;
  // The 4k grid ends up a few hundred pixels wide, so it has to be AREA
  // AVERAGED, not point-sampled: one bilinear tap out of a ~4x4 footprint
  // throws away most of the ink and the attractor reads as faint wisps. Four
  // bilinear taps, one per 2x2 quad, are the exact mean of a 4x4 block, so this
  // one pass is a true 4096 -> 1024 box filter (a per-frame generateMipmap does
  // the same job in twelve passes of bandwidth, and cost ~15fps). It also
  // leaves the exposure alone: dividing by 16 here cancels against the res² in
  // tuneExposure(), so the native exposure constant stays correct.
  const DOWN_FS = `#version 300 es
  precision highp float;
  in vec2 vUV;
  uniform sampler2D uAccum;
  uniform float uTexel;      // 1 / 4096
  out vec4 o;
  void main() {
    float d = texture(uAccum, vUV + vec2( uTexel,  uTexel)).r
            + texture(uAccum, vUV + vec2(-uTexel,  uTexel)).r
            + texture(uAccum, vUV + vec2( uTexel, -uTexel)).r
            + texture(uAccum, vUV + vec2(-uTexel, -uTexel)).r;
    o = vec4(d * 0.25, 0.0, 0.0, 1.0);
  }`;

  // exposure, 1-exp, S-curve, gamma, LUT — the native tonemap, plus its
  // aspect-fit, which fills the surround with LUT(0) = the paper colour.
  const TONE_FS = `#version 300 es
  precision highp float;
  in vec2 vUV;
  uniform sampler2D uAccum;
  uniform sampler2D uLUT;
  uniform float uExposure, uGamma, uAspect;
  out vec4 o;
  void main() {
    vec2 c = vUV - 0.5;
    if (uAspect > 1.0) c.x *= uAspect; else c.y /= uAspect;
    vec2 uv = c + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
      o = vec4(texture(uLUT, vec2(0.0, 0.5)).rgb, 1.0);
      return;
    }
    float d = texture(uAccum, uv).r;
    float t = 1.0 - exp(-max(d * uExposure, 0.0));
    t = t * t * (3.0 - 2.0 * t);                     // S-curve contrast
    t = pow(clamp(t, 0.0, 1.0), uGamma);
    o = vec4(texture(uLUT, vec2(t, 0.5)).rgb, 1.0);
  }`;

  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src.trim());
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = (vs, fs, tfVaryings) => {
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    if (tfVaryings) gl.transformFeedbackVaryings(p, tfVaryings, gl.SEPARATE_ATTRIBS);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  };

  const pSplat = prog(SPLAT_VS, SPLAT_FS);
  const pStep = prog(STEP_VS, STEP_FS, ['vState']);
  const pDown = prog(TONE_VS, DOWN_FS);
  const pTone = prog(TONE_VS, TONE_FS);
  const uDown = { accum: gl.getUniformLocation(pDown, 'uAccum'), texel: gl.getUniformLocation(pDown, 'uTexel') };
  const uSplat = {
    ab: gl.getUniformLocation(pSplat, 'uAB'),
    invR: gl.getUniformLocation(pSplat, 'uInvR'),
    dep: gl.getUniformLocation(pSplat, 'uDeposit')
  };
  const uStep = { ab: gl.getUniformLocation(pStep, 'uAB') };
  const uTone = {
    accum: gl.getUniformLocation(pTone, 'uAccum'), lut: gl.getUniformLocation(pTone, 'uLUT'),
    exposure: gl.getUniformLocation(pTone, 'uExposure'), gamma: gl.getUniformLocation(pTone, 'uGamma'),
    aspect: gl.getUniformLocation(pTone, 'uAspect')
  };

  // ---- the seed cloud: a line, hashed once (fixed seeds => no shimmer) -----
  const pcg = (v) => {
    const state = (Math.imul(v, 747796405) + 2891336453) >>> 0;
    const word = Math.imul((state >>> ((state >>> 28) + 4)) ^ state, 277803737) >>> 0;
    return ((word >>> 22) ^ word) >>> 0;
  };
  const seeds = new Float32Array(CFG.points * 2);
  for (let i = 0; i < CFG.points; i++) {
    seeds[i * 2] = pcg(i * 2 + 1) / 4294967295 * 2 - 1;
    seeds[i * 2 + 1] = (pcg(i * 2 + 2) / 4294967295 - 0.5) * 0.02;
  }
  const seedBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, seedBuf);
  gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW);

  // Ping-pong state buffers. WebGL2 refuses (INVALID_OPERATION) to bind a
  // buffer to the transform-feedback point while it is bound anywhere else, so
  // there is exactly ONE vertex array and attribute 0 is re-pointed at the
  // source buffer each pass, leaving the destination buffer bound nowhere.
  const bufs = [gl.createBuffer(), gl.createBuffer()];
  for (const b of bufs) {
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, seeds.byteLength, gl.DYNAMIC_COPY);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.enableVertexAttribArray(0);
  gl.bindVertexArray(null);
  const useState = (buf) => {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  };
  const tf = gl.createTransformFeedback();
  const emptyVAO = gl.createVertexArray();

  // ---- accumulation target ------------------------------------------------
  // R16F is renderable *and* blendable under EXT_color_buffer_float; 32-bit
  // float blending would also need EXT_float_blend, so 8-bit is the fallback
  // (one deposit = one LSB, exact to 255 hits — far past visual saturation).
  const float16 = !!gl.getExtension('EXT_color_buffer_float');
  const RES = CFG.res;
  const SMALL = RES / 4;             // what the downsample pass writes
  const plane = (size) => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    if (float16) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, size, size, 0, gl.RED, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const f = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex: t, fbo: f, size };
  };
  const accum = plane(RES);          // where the orbits deposit
  const small = plane(SMALL);        // the box-filtered version the tonemap reads

  const DEPOSIT = float16 ? 1.0 : 1 / 255;
  const lutTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, lutTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, buildLUT(CFG.hue0));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  // straight out of tuneExposure(): a one-frame trail (decay 0) and neutral
  // balance (gain 1) reduce it to a constant
  const EXPOSURE = CFG.exposureK * RES * RES / (CFG.points * (CFG.steps - CFG.skip)) / DEPOSIT;
  const CHUNKS = Math.ceil((CFG.steps - CFG.skip) / CFG.chunk);

  // ---- sizing -------------------------------------------------------------
  let cw = 0, ch = 0, dirty = true;
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const r = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.min(RES, Math.round(r.width * dpr)));
    const h = Math.max(1, Math.min(RES, Math.round(r.height * dpr)));
    if (w !== cw || h !== ch) { cw = canvas.width = w; ch = canvas.height = h; dirty = true; }
  }
  new ResizeObserver(resize).observe(canvas);
  resize();

  // ---- draw ---------------------------------------------------------------
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE);   // additive: the density accumulates
  gl.clearColor(0, 0, 0, 0);

  function draw(a, b, hue) {
    // one frame = one complete redraw of the fixed seed cloud (trail: 1 frame)
    gl.bindBuffer(gl.COPY_READ_BUFFER, seedBuf);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, bufs[0]);
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, seeds.byteLength);
    gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);   // or bufs[0] can't be a TF target

    gl.bindFramebuffer(gl.FRAMEBUFFER, accum.fbo);
    gl.viewport(0, 0, RES, RES);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);

    let src = 0;
    for (let c = 0; c < CHUNKS; c++) {
      gl.useProgram(pSplat);
      gl.uniform2f(uSplat.ab, a, b);
      gl.uniform1f(uSplat.invR, 1 / CFG.viewR);
      gl.uniform1f(uSplat.dep, DEPOSIT);
      useState(bufs[src]);
      gl.drawArraysInstanced(gl.POINTS, 0, CFG.points, CFG.chunk);
      if (c === CHUNKS - 1) break;
      // advance the orbits by one chunk for the next pass
      gl.useProgram(pStep);
      gl.uniform2f(uStep.ab, a, b);
      gl.enable(gl.RASTERIZER_DISCARD);
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, bufs[1 - src]);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, CFG.points);
      gl.endTransformFeedback();
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
      gl.disable(gl.RASTERIZER_DISCARD);
      src = 1 - src;
    }

    gl.disable(gl.BLEND);
    gl.bindVertexArray(emptyVAO);

    // 4096 -> 1024 box filter
    gl.bindFramebuffer(gl.FRAMEBUFFER, small.fbo);
    gl.viewport(0, 0, SMALL, SMALL);
    gl.useProgram(pDown);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, accum.tex);
    gl.uniform1i(uDown.accum, 0);
    gl.uniform1f(uDown.texel, 1 / RES);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, cw, ch);
    gl.useProgram(pTone);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, small.tex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, lutTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, buildLUT(hue));
    gl.uniform1i(uTone.accum, 0);
    gl.uniform1i(uTone.lut, 1);
    gl.uniform1f(uTone.exposure, EXPOSURE);
    gl.uniform1f(uTone.gamma, CFG.gamma);
    gl.uniform1f(uTone.aspect, cw / ch);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.BLEND);
  }

  // Where to start the wander. Coverage of the (a,b) family swings wildly --
  // some parameter pairs are a bare sliver, others fill the square -- so the
  // opening frame is a hand-picked rich one (a 128-cell coverage scan over
  // t in [0,24) puts t = 6 about 17x richer than the t = 0 neighbourhood).
  const START_T = 6.0;

  // endless wander: incommensurate sines, so (a,b) never repeats
  const wander = (t) => [
    Math.PI * (1 + 0.95 * (0.7 * Math.sin(t) + 0.3 * Math.sin(2.414 * t + 1.3))),
    Math.PI * (1 + 0.95 * (0.7 * Math.sin(1.618 * t + 0.7) + 0.3 * Math.sin(3.303 * t)))
  ];

  const handle = document.getElementById('speed');

  if (still) {
    if (handle) handle.hidden = true;   // nothing to set the speed of
    const drawStill = () => { if (dirty) { dirty = false; const [a, b] = wander(START_T); draw(a, b, CFG.hue0); } };
    drawStill();
    new ResizeObserver(() => { resize(); drawStill(); }).observe(canvas);
    return;
  }

  // ---- the speed handle on the masthead rule ------------------------------
  // Position along the line (0 left .. 1 right) maps to a speed multiplier
  // geometrically, so the centre reads as the natural middle of the range.
  let speed = CFG.speedCentre;
  if (handle) {
    const track = () => handle.parentElement.getBoundingClientRect();
    const setPos = (p) => {
      p = p < 0 ? 0 : p > 1 ? 1 : p;
      speed = CFG.speedCentre * Math.pow(CFG.speedSpan, (p - 0.5) * 2);
      handle.style.left = (p * 100) + '%';
      handle.setAttribute('aria-valuenow', Math.round(p * 100));
      handle.setAttribute('aria-valuetext', speed.toFixed(2) + '× speed');
    };
    const posOf = (clientX) => { const r = track(); return (clientX - r.left) / r.width; };
    let held = false;
    handle.addEventListener('pointerdown', (e) => {
      held = true;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('is-dragging');
      e.preventDefault();
    });
    handle.addEventListener('pointermove', (e) => { if (held) setPos(posOf(e.clientX)); });
    const release = (e) => {
      if (!held) return;
      held = false;
      handle.classList.remove('is-dragging');
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
    };
    handle.addEventListener('pointerup', release);
    handle.addEventListener('pointercancel', release);
    handle.addEventListener('keydown', (e) => {
      const p = (+handle.getAttribute('aria-valuenow')) / 100;
      const nudge = e.shiftKey ? 0.1 : 0.02;
      if (e.key === 'ArrowLeft') setPos(p - nudge);
      else if (e.key === 'ArrowRight') setPos(p + nudge);
      else if (e.key === 'Home') setPos(0.5);
      else return;
      e.preventDefault();
    });
    setPos(0.5);
  }

  // Don't render while the drawing is scrolled out of view (or the tab is
  // hidden — requestAnimationFrame already handles that one).
  let visible = true;
  new IntersectionObserver((es) => { visible = es[0].isIntersecting; }).observe(canvas);

  let wanderT = START_T, hue = CFG.hue0, last = performance.now();
  function frame(now) {
    const dt = Math.min(now - last, 100) / 16.6667;   // in 60Hz frame units
    last = now;
    if (visible) {
      wanderT += CFG.wanderRate * speed * dt;
      hue = (hue + (360 / (CFG.hueSeconds * 60)) * speed * dt) % 360;
      const [a, b] = wander(wanderT);
      draw(a, b, hue);
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
