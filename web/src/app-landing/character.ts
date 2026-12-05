// Reuse boy.dev's rigged character and its authored seated leg animation.
type Character = HTMLElement & {
  loaded: boolean;
  timeScale: number;
  play: () => void;
  pause: () => void;
};
const viewer = document.querySelector<Character>("#heading-boy")!;
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const syncMotion = () => {
  if (!viewer.loaded) return;
  if (
    document.hidden ||
    reduced.matches ||
    document.body.dataset.motion === "paused"
  )
    viewer.pause();
  else viewer.play();
};
viewer.addEventListener("load", () => {
  viewer.parentElement!.classList.add("loaded");
  viewer.timeScale = 0.8;
  syncMotion();
});
viewer.addEventListener("error", () =>
  viewer.parentElement!.classList.remove("loaded"),
);
new MutationObserver(syncMotion).observe(document.body, {
  attributes: true,
  attributeFilter: ["data-motion"],
});
document.addEventListener("visibilitychange", syncMotion);
reduced.addEventListener("change", syncMotion);

// Configure the local Draco decoder before model-viewer upgrades the element.
const globals = window as unknown as {
  ModelViewerElement: { dracoDecoderLocation: string };
};
globals.ModelViewerElement = { dracoDecoderLocation: "/app-assets/character/draco/" };
const runtime = document.createElement("script");
runtime.type = "module";
runtime.src = "/app-assets/character/model-viewer.min.js";
runtime.addEventListener("load", () =>
  viewer.setAttribute("src", "/app-assets/character/mini-me.glb"),
);
document.head.append(runtime);

// A small post-process only runs during brief tape faults. Capture the model's
// displayed frame; its own renderer still owns lighting, rigging and animation.
const shell = viewer.parentElement!;
const overlay = document.createElement("canvas");
overlay.className = "character-glitch";
overlay.setAttribute("aria-hidden", "true");
const gl = overlay.getContext("webgl", {
  alpha: true,
  premultipliedAlpha: false,
});
let drawGlitch = (_time: number) => {};
if (gl) {
  try {
    const program = gl.createProgram()!;
    for (const [type, source] of [
      [
        gl.VERTEX_SHADER,
        `attribute vec2 p;varying vec2 uv;void main(){uv=p*.5+.5;gl_Position=vec4(p,0.,1.);}`,
      ],
      [
        gl.FRAGMENT_SHADER,
        `precision mediump float;varying vec2 uv;uniform sampler2D boy;uniform float tape;
      float hash(float n){return fract(sin(n*17.13)*437.19);}
      void main(){float row=floor(uv.y*23.);float tick=floor(tape*18.);
        float slip=(hash(row+tick)-.5)*step(.62,hash(row+tick*.7))*.065;
        vec2 q=uv+vec2(slip,0.);vec4 c=texture2D(boy,q);
        vec4 r=texture2D(boy,q+vec2(.012,0.)),b=texture2D(boy,q-vec2(.012,0.));
        float a=max(c.a,max(r.a,b.a));float scan=1.-step(.88,hash(row+tick))*.23;
        gl_FragColor=vec4(vec3(r.r*r.a,c.g*c.a,b.b*b.a)/max(a,.001)*scan,a);}`,
      ],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw Error("Character shader");
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw Error("Character shader link");
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    const p = gl.getAttribLocation(program, "p");
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    const time = gl.getUniformLocation(program, "tape");
    let lastCapture = -1,
      pending = false,
      ready = false,
      active = false;
    const stop = () => {
      active = false;
      shell.classList.remove("glitching");
    };
    overlay.addEventListener("webglcontextlost", () => {
      stop();
      drawGlitch = () => {};
    });
    shell.append(overlay);
    drawGlitch = (elapsed) => {
      const phase = elapsed % 7.3;
      active =
        phase > 0.8 &&
        phase < 1.45 &&
        viewer.loaded &&
        !reduced.matches &&
        !document.hidden &&
        document.body.dataset.motion !== "paused";
      if (!active) {
        stop();
        return;
      }
      if (!pending && elapsed - lastCapture > 0.12) {
        pending = true;
        lastCapture = elapsed;
        const snapshot = new Image();
        snapshot.onload = () => {
          pending = false;
          if (!active) return;
          overlay.width = snapshot.width;
          overlay.height = snapshot.height;
          gl.viewport(0, 0, overlay.width, overlay.height);
          gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            gl.RGBA,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            snapshot,
          );
          ready = true;
        };
        snapshot.onerror = () => {
          pending = false;
          stop();
        };
        snapshot.src = (
          viewer as Character & { toDataURL: () => string }
        ).toDataURL();
      }
      if (ready) {
        shell.classList.add("glitching");
        gl.uniform1f(time, elapsed);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };
  } catch {
    shell.classList.remove("glitching");
  }
}
export function renderCharacterGlitch(time: number) {
  drawGlitch(time);
}
// A paused/static forest may stop its frame loop before rendering another frame.
new MutationObserver(() => {
  if (document.body.dataset.motion === "paused")
    shell.classList.remove("glitching");
}).observe(document.body, {
  attributes: true,
  attributeFilter: ["data-motion"],
});
reduced.addEventListener("change", () => {
  if (reduced.matches) shell.classList.remove("glitching");
});
