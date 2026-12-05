// A tiny transparent shader surface, driven by the forest's existing clock.
// The DOM label remains the accessible name and the no-WebGL fallback.
export function createButtonShader() {
  const button = document.querySelector<HTMLAnchorElement>(".download")!;
  const label = button.querySelector("span")!;
  const canvas = document.createElement("canvas");
  canvas.className = "button-glitch";
  canvas.setAttribute("aria-hidden", "true");
  const gl = canvas.getContext("webgl", {
    alpha: true,
    antialias: false,
    premultipliedAlpha: false,
    powerPreference: "low-power",
  });
  let stopped = false;
  let observer: MutationObserver | undefined;
  let resize: ResizeObserver | undefined;
  let lastElapsed = 0,
    lastLabel = "";
  const stop = () => {
    stopped = true;
    observer?.disconnect();
    resize?.disconnect();
    delete button.dataset.shader;
    canvas.remove();
  };
  if (!gl) return { render() {}, stop };
  try {
    const program = gl.createProgram()!;
    for (const [type, source] of [
      [
        gl.VERTEX_SHADER,
        `attribute vec2 position;varying vec2 uv;
        void main(){uv=position*.5+.5;gl_Position=vec4(position,0.,1.);}`,
      ],
      [
        gl.FRAGMENT_SHADER,
        `precision mediump float;
        varying vec2 uv;uniform sampler2D lettering;
        uniform vec2 size;uniform float glitchTime;
        float hash(float n){return fract(sin(n*17.13)*437.19);}
        void main(){
          // A soft, brief tape fault every six seconds; no full-button flashes.
          float phase=mod(glitchTime,6.4);
          float pulse=smoothstep(.65,.8,phase)*(1.-smoothstep(1.15,1.4,phase));
          float tick=floor(glitchTime*18.);
          float row=floor(uv.y*13.);
          float slip=(hash(row+tick)-.5)*step(.58,hash(row+tick*.7))*8.*pulse;
          vec2 q=uv+vec2(slip/size.x,0.);
          float split=2.8*pulse/size.x;
          float r=texture2D(lettering,q+vec2(split,0.)).a;
          float g=texture2D(lettering,q).a;
          float b=texture2D(lettering,q-vec2(split,0.)).a;
          float a=max(r,max(g,b));
          vec3 color=vec3(r*.9,g,b*.96)/max(a,.001);
          float scan=step(.92,hash(row+tick))*pulse*.13;
          // A fine cyan/magenta interference band travels through the glass.
          vec3 tint=mix(vec3(.25,1.,.8),vec3(1.,.3,.65),hash(row));
          gl_FragColor=vec4(mix(tint,color,a/max(a+scan,.001)),max(a,scan));
        }`,
      ],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw new Error(gl.getShaderInfoLog(shader) || "Button shader failed");
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error("Button shader link failed");
    gl.useProgram(program);
    const vertices = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    const position = gl.getAttribLocation(program, "position");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const time = gl.getUniformLocation(program, "glitchTime");
    const size = gl.getUniformLocation(program, "size");
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    button.append(canvas);
    canvas.addEventListener("webglcontextlost", () => {
      stop();
    });
    const controller = {
      stop,
      render(elapsed: number) {
        lastElapsed = elapsed;
        if (stopped) return;
        const width = button.clientWidth,
          height = button.clientHeight;
        if (!width || !height) {
          delete button.dataset.shader;
          return;
        }
        const content = label.textContent || "";
        const ratio = Math.min(devicePixelRatio || 1, 2);
        const w = Math.round(width * ratio),
          h = Math.round(height * ratio);
        if (
          canvas.width !== w ||
          canvas.height !== h ||
          lastLabel !== content
        ) {
          lastLabel = content;
          canvas.width = w;
          canvas.height = h;
          const text = document.createElement("canvas");
          text.width = w;
          text.height = h;
          const ctx = text.getContext("2d");
          if (!ctx) {
            stop();
            return;
          }
          const style = getComputedStyle(button);
          ctx.scale(ratio, ratio);
          ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          ctx.fillStyle = "white";
          ctx.textBaseline = "middle";
          const chars = Array.from(content);
          const spacing = parseFloat(style.letterSpacing) || 0;
          const widths = chars.map((char) => ctx.measureText(char).width);
          let x =
            (width -
              widths.reduce((a, b) => a + b, 0) -
              spacing * (chars.length - 1)) /
            2;
          chars.forEach((char, i) => {
            ctx.fillText(char, x, height / 2 + 0.5);
            x += widths[i]! + spacing;
          });
          gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            gl.RGBA,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            text,
          );
          gl.viewport(0, 0, w, h);
          gl.uniform2f(size, width, height);
        }
        gl.uniform1f(time, elapsed);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        button.dataset.shader = "ready";
      },
    };
    // Account state can reveal/change this button while the forest is paused.
    observer = new MutationObserver(() => controller.render(lastElapsed));
    observer.observe(button, {
      attributes: true,
      attributeFilter: ["hidden"],
      childList: true,
      subtree: true,
      characterData: true,
    });
    resize = new ResizeObserver(() => controller.render(lastElapsed));
    resize.observe(button);
    return controller;
  } catch {
    stop();
    return { render() {}, stop };
  }
}
