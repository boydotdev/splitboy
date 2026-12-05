import "./purchase";
import { createButtonShader } from "./button";
import { renderCharacterGlitch } from "./character";
import { readMusicEnergy } from "./music";
// Dependency-free crystal forest with slowly dissolving procedural models.
import {
  add,
  cross,
  normal,
  dot,
  treeMesh,
  type Vec3,
  type TreeSettings,
} from "./tree";
let seed = 47;
const random = () =>
  (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;

const tree = {
  height: 1,
  density: 0.72,
  spread: 0.7,
  leafSize: 0.24,
  colorA: [0.08, 0.43, 0.31] as Vec3,
  colorB: [0.37, 0.76, 0.65] as Vec3,
  colorMix: 0.45,
  mirrors: 6,
  recursion: 2.4,
  phase: 0,
};
const palettes: [Vec3, Vec3][] = [
  [
    [0.12, 0.64, 0.17],
    [0.62, 0.85, 0.18],
  ],
  [
    [0.03, 0.52, 0.35],
    [0.32, 0.87, 0.62],
  ],
  [
    [0.22, 0.58, 0.08],
    [0.93, 0.67, 0.12],
  ],
  [
    [0.06, 0.59, 0.32],
    [0.74, 0.28, 0.48],
  ],
  [
    [0.1, 0.4, 0.26],
    [0.3, 0.71, 0.84],
  ],
];
let regenerate = (_manual = true) => {};
function randomizeTree(manual = true) {
  seed = crypto.getRandomValues(new Uint32Array(1))[0]!;
  tree.height = 0.8 + random() * 0.6;
  tree.density = 0.4 + random() * 0.6;
  tree.spread = 0.45 + random() * 0.55;
  tree.leafSize = 0.16 + random() * 0.18;
  [tree.colorA, tree.colorB] =
    palettes[Math.floor(random() * palettes.length)]!;
  tree.colorMix = 0.15 + random() * 0.75;
  tree.mirrors = [5, 6, 8, 10][Math.floor(random() * 4)]!;
  tree.recursion = 2.1 + random() * 0.8;
  tree.phase = random() * Math.PI * 2;
  regenerate(manual);
}
document.addEventListener("click", (event) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    (event.target instanceof Element && event.target.closest("a, button, input, label, summary, .purchase"))
  )
    return;
  randomizeTree();
});

const canvas = document.querySelector<HTMLCanvasElement>("#forest")!;
const motion = document.querySelector<HTMLButtonElement>(".motion")!;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let paused = reducedMotion.matches;
let frame = 0;
let disposed = false;
const buttonShader = createButtonShader();

function fallback() {
  buttonShader.stop();
  document.body.dataset.motion = "paused";
  // Canvas replacement also works after an exhausted/lost WebGL context.
  const still = document.createElement("canvas");
  still.id = "forest";
  still.setAttribute("aria-hidden", "true");
  still.width = 1200;
  still.height = 1200;
  canvas.replaceWith(still);
  const ctx = still.getContext("2d");
  if (!ctx) return;
  const paint = () => {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#080f0e";
    ctx.fillRect(0, 0, 1200, 1200);
    const branch = (
      x: number,
      y: number,
      a: number,
      l: number,
      w: number,
      depth: number,
    ) => {
      const ex = x + Math.cos(a) * l,
        ey = y + Math.sin(a) * l;
      ctx.strokeStyle = depth > 3 ? "#405e4b" : "#627b5b";
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(
        x + Math.cos(a + 0.22) * l * 0.55,
        y + Math.sin(a + 0.22) * l * 0.55,
        ex,
        ey,
      );
      ctx.stroke();
      if (depth < 3) {
        ctx.save();
        ctx.translate(ex, ey);
        ctx.rotate(a);
        const color = random() < tree.colorMix ? tree.colorB : tree.colorA;
        ctx.fillStyle = `rgb(${color.map((n) => Math.round(n * 255)).join(",")})`;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(9, -6);
        ctx.lineTo(22, 0);
        ctx.lineTo(9, 5);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
      if (depth > 0)
        for (const d of [-tree.spread, tree.spread * 0.75])
          branch(ex, ey, a + d, l * 0.72, w * 0.6, depth - 1);
    };
    ctx.save();
    ctx.translate(600, 600);
    for (let i = 0; i < tree.mirrors; i++) {
      ctx.rotate((Math.PI * 2) / tree.mirrors);
      branch(
        0,
        100,
        -Math.PI / 2,
        190 * tree.height,
        28,
        6 + Math.round(tree.density),
      );
    }
    ctx.restore();
    // A complete moonlit lake remains visible without a GPU.
    const glow = ctx.createRadialGradient(816, 276, 15, 816, 276, 110);
    glow.addColorStop(0, '#ddf6f280');
    glow.addColorStop(1, '#b1eced00');
    ctx.fillStyle = glow;
    ctx.fillRect(700, 160, 232, 232);
    ctx.fillStyle = '#e1ede6';
    ctx.beginPath(); ctx.arc(816, 276, 42, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#536b6830';
    for (const [x, y, radius] of [[802, 266, 12], [831, 283, 9], [811, 293, 7]]) {
      ctx.beginPath(); ctx.arc(x!, y!, radius!, 0, Math.PI * 2); ctx.fill();
    }
    ctx.save();
    ctx.beginPath(); ctx.ellipse(720, 984, 408, 126, 0, 0, Math.PI * 2); ctx.clip();
    ctx.fillStyle = '#07191de8'; ctx.fillRect(290, 850, 850, 270);
    for (let row = 0; row < 34; row++) {
      const y = 900 + row * 5.8;
      const width = 8 + Math.sin(row * 1.7) * 6 + (34 - row) * .9;
      ctx.fillStyle = `rgba(185,225,216,${.1 + (34 - row) / 65})`;
      ctx.fillRect(816 - width + Math.sin(row) * 9, y, width * 2, 2);
    }
    ctx.restore();
  };
  regenerate = paint;
  paint();
}

function start() {
  const gl = canvas.getContext("webgl", {
    alpha: false,
    antialias: false,
    powerPreference: "low-power",
  });
  if (!gl) {
    fallback();
    return;
  }
  function program(vertex: string, fragment: string) {
    const p = gl!.createProgram()!;
    for (const [type, source] of [
      [gl!.VERTEX_SHADER, vertex],
      [gl!.FRAGMENT_SHADER, fragment],
    ] as const) {
      const s = gl!.createShader(type)!;
      gl!.shaderSource(s, source);
      gl!.compileShader(s);
      if (!gl!.getShaderParameter(s, gl!.COMPILE_STATUS))
        throw new Error(gl!.getShaderInfoLog(s) || "Shader failed");
      gl!.attachShader(p, s);
      gl!.deleteShader(s);
    }
    gl!.linkProgram(p);
    if (!gl!.getProgramParameter(p, gl!.LINK_STATUS))
      throw new Error("Forest shader link failed");
    return p;
  }
  const forest = program(
    `
    attribute vec3 position; attribute vec3 normal; attribute float bark;
    uniform mat4 camera; uniform mat4 projection; uniform float turn; uniform vec3 offset;
    varying vec3 vNormal; varying vec3 vPosition; varying float vBark; varying float vDepth;
    void main(){
      float c=cos(turn),s=sin(turn);
      mat3 rotate=mat3(c,0.,s,0.,1.,0.,-s,0.,c);
      vec3 p=rotate*position+offset;
      vec4 view=camera*vec4(p,1.);
      vNormal=rotate*normal;vPosition=p;vBark=bark;vDepth=-view.z;
      gl_Position=projection*view;
    }`,
    `
    precision mediump float;
    uniform vec3 eye; uniform float lightTime;
    uniform vec3 colorA; uniform vec3 colorB; uniform float colorMix;
    varying vec3 vNormal; varying vec3 vPosition; varying float vBark; varying float vDepth;
    void main(){
      vec3 n=normalize(vNormal);
      vec3 view=normalize(eye-vPosition);
      float isLeaf=step(1.5,vBark);
      if(isLeaf>.5 && dot(n,view)<0.) n=-n;
      vec3 light=normalize(vec3(-3.+sin(lightTime*.18),5.,4.));
      float key=max(0.,dot(n,light));
      float back=max(0.,dot(-n,light));
      float rim=pow(1.-max(0.,dot(n,view)),3.);
      float sparkle=pow(max(0.,dot(n,normalize(light+view))),mix(70.,28.,isLeaf));
      float bounce=max(0.,dot(n,normalize(vec3(3.,-1.,-2.))));
      vec3 ice=mix(vec3(.06,.17,.19),vec3(.53,.78,.74),key);
      ice+=vec3(.12,.43,.28)*bounce+vec3(.42,.72,.80)*rim;
      ice+=vec3(.82,.97,1.)*sparkle*1.6;
      ice*=mix(.78,1.05,clamp(vBark,0.,1.));
      float blend=smoothstep(1.-colorMix-.15,1.-colorMix+.15,vBark-2.);
      vec3 pigment=mix(colorA,colorB,blend);
      vec3 green=pigment*(.18+key*.9+back*.35);
      green+=mix(pigment,vec3(.8,1.,.85),.55)*sparkle*.7;
      green*=.8+(vBark-2.)*.35;
      vec3 color=mix(ice,green,isLeaf);
      color=mix(color,vec3(.025,.055,.046),smoothstep(8.,22.,vDepth));
      gl_FragColor=vec4(color,1.);
    }`,
  );
  const mirror = program(
    `attribute vec2 position; varying vec2 uv; void main(){uv=position*.5+.5;gl_Position=vec4(position,0.,1.);}`,
    `
    precision mediump float;
    varying vec2 uv;uniform sampler2D scene;uniform sampler2D incoming;
    uniform float aspect;uniform float time;uniform float dissolve;uniform float music;
    uniform vec3 lens;uniform vec3 nextLens;
    mat2 rotation(float a){return mat2(cos(a),-sin(a),sin(a),cos(a));}
    vec2 fold(vec2 p,float twist,float mirrors){
      float wedge=6.28318530718/mirrors;
      float a=atan(p.y,p.x)+twist;
      a=abs(mod(a+wedge*.5,wedge)-wedge*.5);
      return vec2(cos(a),sin(a))*length(p);
    }
    vec3 crystal(sampler2D image,vec2 q,float split){
      vec2 at=1.-abs(mod(q,2.)-1.);
      vec2 d=vec2(split,-split*.65);
      return vec3(texture2D(image,at+d).r,texture2D(image,at).g,texture2D(image,at-d).b);
    }
    vec3 tunnel(sampler2D image,vec2 p,vec3 optics){
      vec2 q=fold(p,time*.045+optics.z,optics.x);
      q=rotation(-1.+time*.018)*q;
      vec3 c=crystal(image,vec2(.38,.20)+q*.95,.001);
      float weight=.34;
      for(int i=0;i<3;i++){
        q=fold(q*optics.y-vec2(.36,.19),-time*.025+float(i)*.8,optics.x);
        q=rotation(.7+optics.z*.15)*q;
        vec3 echo=crystal(image,q+vec2(.28,.27),.0015+float(i)*.0005);
        c+=echo*weight*(1.-c*.65);
        weight*=.53;
      }
      return c;
    }
    vec3 trees(vec2 at){
      vec2 p=(at-.5)*vec2(aspect,1.)*(1.-music*.025);
      vec3 c=tunnel(scene,p,lens);
      if(dissolve>0.) c=mix(c,tunnel(incoming,p,nextLens),dissolve);
      return c;
    }
    float noise(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
    vec3 moon(vec2 at,vec3 c){
      vec2 p=(at-vec2(.68,.77))*vec2(aspect,1.);
      float radius=.038;
      float d=length(p);
      c+=vec3(.3,.56,.55)*exp(-d*32.)*.25;
      float disc=1.-smoothstep(radius-.001,radius+.001,d);
      float shade=.94-length(p)*2.1+noise(floor(p*6000.))*.025;
      shade-=.14*(1.-smoothstep(.009,.015,length(p-vec2(-.012,.009))));
      shade-=.12*(1.-smoothstep(.005,.011,length(p-vec2(.006,-.015))));
      shade-=.09*(1.-smoothstep(.004,.008,length(p-vec2(.018,.010))));
      shade+=.05*exp(-abs(length(p-vec2(-.01,-.021))-.006)*1500.);
      return mix(c,vec3(.87,.94,.88)*shade,disc);
    }
    void main(){
      vec2 p=(uv-.5)*vec2(aspect,1.)*(1.-music*.025);
      vec3 c=trees(uv);
      // Keep the moon readable within the crystal canopy, above the water.
      float clearing=exp(-length((uv-vec2(.68,.77))*vec2(aspect,1.))*8.);
      c=mix(c,vec3(.025,.06,.073),clearing*.8);
      c=moon(uv,c);
      // The shallow lake reflects the same moving trees and moon. Its ripples
      // share the forest clock, so pause and reduced motion freeze the water.
      vec2 shore=(uv-vec2(.60,.18))/vec2(.34,.105);
      float edge=length(shore)+sin(uv.x*39.)*.04+sin(uv.x*79.+uv.y*21.)*.025;
      float bank=(1.-smoothstep(1.01,1.18,edge))*.65;
      c=mix(c,vec3(.026,.07,.061),bank);
      float lake=1.-smoothstep(.965,1.025,edge);
      if(lake>0.){
        float depth=clamp((.30-uv.y)/.23,0.,1.);
        float ripple=(sin(uv.y*310.+time*1.7)+sin(uv.y*173.-time*.9))* .0035*depth;
        vec2 reflected=vec2(uv.x+ripple,.32+(.30-uv.y)*3.1);
        vec3 water=moon(reflected,trees(reflected)*.44);
        water=mix(vec3(.018,.06,.075),water,.72);
        float path=exp(-pow((uv.x-.68-ripple)/(.018+depth*.05),2.));
        float glint=pow(max(0.,sin(uv.y*430.+time*2.+sin(uv.x*110.))),8.);
        water+=vec3(.52,.74,.7)*path*glint*.35;
        c=mix(c,water,lake);
        c+=vec3(.13,.32,.28)*exp(-abs(edge-1.)*100.)*.4;
      }
      float vignette=1.-smoothstep(.35,1.35,length(p))*.6;
      float grain=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453);
      gl_FragColor=vec4(c*vignette*(1.+music*.055)+(grain-.5)*.018,1.);
    }`,
  );
  type Model = {
    geometry: WebGLBuffer;
    vertexCount: number;
    settings: TreeSettings;
  };
  const uploadTree = (mesh: Float32Array, settings: TreeSettings): Model => {
    const geometry = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, geometry);
    gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);
    return { geometry, vertexCount: mesh.length / 7, settings };
  };
  let current = uploadTree(treeMesh(tree, seed, innerWidth < 600), { ...tree });
  let next: Model | null = null;
  let fadeStart = 0,
    nextAt = 21;
  type BuildRequest = {
    settings: TreeSettings;
    seed: number;
    compact: boolean;
    manual: boolean;
  };
  let pending: BuildRequest | null = null;
  let queued: BuildRequest | null = null;
  let worker: Worker | null = null;
  const triangle = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, triangle);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 3, -1, -1, 3]),
    gl.STATIC_DRAW,
  );
  const size = Math.min(
    gl.getParameter(gl.MAX_TEXTURE_SIZE),
    innerWidth < 600 ? 768 : 1280,
  );
  const textures = [0, 1].map(() => {
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      size,
      size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    return texture;
  });
  const depth = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, size, size);
  const target = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, target);
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    textures[0]!,
    0,
  );
  gl.framebufferRenderbuffer(
    gl.FRAMEBUFFER,
    gl.DEPTH_ATTACHMENT,
    gl.RENDERBUFFER,
    depth,
  );
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
    throw new Error("Forest framebuffer unavailable");
  try {
    worker = new Worker(new URL("./tree.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    /* A blocked worker falls back to bounded synchronous generation. */
  }
  const loc = (p: WebGLProgram, name: string) => gl.getUniformLocation(p, name);
  const uniforms = {
    camera: loc(forest, "camera"),
    eye: loc(forest, "eye"),
    lightTime: loc(forest, "lightTime"),
    colorA: loc(forest, "colorA"),
    colorB: loc(forest, "colorB"),
    colorMix: loc(forest, "colorMix"),
    lens: loc(mirror, "lens"),
    nextLens: loc(mirror, "nextLens"),
    dissolve: loc(mirror, "dissolve"),
    scene: loc(mirror, "scene"),
    incoming: loc(mirror, "incoming"),
    projection: loc(forest, "projection"),
    turn: loc(forest, "turn"),
    offset: loc(forest, "offset"),
    aspect: loc(mirror, "aspect"),
    time: loc(mirror, "time"),
    music: loc(mirror, "music"),
  };
  const attributes = {
    position: gl.getAttribLocation(forest, "position"),
    normal: gl.getAttribLocation(forest, "normal"),
    bark: gl.getAttribLocation(forest, "bark"),
    screen: gl.getAttribLocation(mirror, "position"),
  };
  let x = 0,
    y = 0,
    px = 0,
    py = 0,
    elapsed = 12,
    music = 0,
    last = 0;
  function render(now: number) {
    if (disposed) return;
    const dt = last ? Math.min((now - last) / 1000, 0.05) : 0;
    last = now;
    if (!paused) {
      elapsed += dt;
      music += (readMusicEnergy() - music) * (1 - Math.exp(-dt * 4));
      const follow = 1 - Math.exp(-dt * 5);
      px += (x - px) * follow;
      py += (y - py) * follow;
    }
    const ratio = Math.min(devicePixelRatio || 1, 1.5);
    const width = Math.round(innerWidth * ratio),
      height = Math.round(innerHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    if (next && elapsed - fadeStart >= 7.5) {
      gl!.deleteBuffer(current.geometry);
      current = next;
      next = null;
      nextAt = elapsed + 9;
    }
    if (!paused && !next && !pending) {
      if (queued) {
        const request = queued;
        queued = null;
        build(request);
      } else if (elapsed >= nextAt) randomizeTree(false);
    }
    const progress = next ? Math.min(1, (elapsed - fadeStart) / 7.5) : 0;
    const dissolve = progress * progress * (3 - 2 * progress);
    const models = next ? [current, next] : [current];
    for (const [slot, model] of models.entries()) {
      gl!.bindFramebuffer(gl!.FRAMEBUFFER, target);
      gl!.framebufferTexture2D(
        gl!.FRAMEBUFFER,
        gl!.COLOR_ATTACHMENT0,
        gl!.TEXTURE_2D,
        textures[slot]!,
        0,
      );
      gl!.viewport(0, 0, size, size);
      gl!.enable(gl!.DEPTH_TEST);
      gl!.clearColor(0.025, 0.055, 0.046, 1);
      gl!.clear(gl!.COLOR_BUFFER_BIT | gl!.DEPTH_BUFFER_BIT);
      gl!.useProgram(forest);
      gl!.bindBuffer(gl!.ARRAY_BUFFER, model.geometry);
      for (const [attribute, count, offset] of [
        [attributes.position, 3, 0],
        [attributes.normal, 3, 12],
        [attributes.bark, 1, 24],
      ]) {
        gl!.enableVertexAttribArray(attribute!);
        gl!.vertexAttribPointer(
          attribute!,
          count!,
          gl!.FLOAT,
          false,
          28,
          offset!,
        );
      }
      // Pointer changes the eye and look-at normal, exposing different branch overlaps.
      const eye: Vec3 = [
        Math.sin(elapsed * 0.035) * 1.8 + px * 2.2,
        0.5 + py * 1.7,
        8.2,
      ];
      gl!.uniform3fv(uniforms.eye, eye);
      gl!.uniform1f(uniforms.lightTime, elapsed);
      gl!.uniform3fv(uniforms.colorA, model.settings.colorA);
      gl!.uniform3fv(uniforms.colorB, model.settings.colorB);
      gl!.uniform1f(uniforms.colorMix, model.settings.colorMix);
      const forward = normal(add(eye, [-0.3, -0.2, 0]));
      const right = normal(cross([0, 1, 0], forward));
      const up = cross(forward, right);
      gl!.uniformMatrix4fv(
        uniforms.camera,
        false,
        new Float32Array([
          right[0],
          up[0],
          forward[0],
          0,
          right[1],
          up[1],
          forward[1],
          0,
          right[2],
          up[2],
          forward[2],
          0,
          -dot(right, eye),
          -dot(up, eye),
          -dot(forward, eye),
          1,
        ]),
      );
      const f = 1 / Math.tan(0.64);
      gl!.uniformMatrix4fv(
        uniforms.projection,
        false,
        new Float32Array([
          f,
          0,
          0,
          0,
          0,
          f,
          0,
          0,
          0,
          0,
          -1.005,
          -1,
          0,
          0,
          -0.2005,
          0,
        ]),
      );
      for (const [i, offset] of [
        [0, [0, 0, 0]],
        [1, [-3, 1, -3]],
        [2, [3, -1, -2]],
      ] as [number, Vec3][]) {
        gl!.uniform1f(uniforms.turn, elapsed * 0.065 + i * 2.1);
        gl!.uniform3fv(uniforms.offset, offset);
        gl!.drawArrays(gl!.TRIANGLES, 0, model.vertexCount);
      }
      for (const a of [attributes.position, attributes.normal, attributes.bark])
        gl!.disableVertexAttribArray(a);
    }
    gl!.bindFramebuffer(gl!.FRAMEBUFFER, null);
    gl!.viewport(0, 0, width, height);
    gl!.disable(gl!.DEPTH_TEST);
    gl!.useProgram(mirror);
    gl!.bindBuffer(gl!.ARRAY_BUFFER, triangle);
    gl!.enableVertexAttribArray(attributes.screen);
    gl!.vertexAttribPointer(attributes.screen, 2, gl!.FLOAT, false, 0, 0);
    gl!.activeTexture(gl!.TEXTURE0);
    gl!.bindTexture(gl!.TEXTURE_2D, textures[0]!);
    gl!.activeTexture(gl!.TEXTURE1);
    gl!.bindTexture(gl!.TEXTURE_2D, textures[1]!);
    gl!.uniform1i(uniforms.scene, 0);
    gl!.uniform1i(uniforms.incoming, 1);
    gl!.uniform1f(uniforms.aspect, width / height);
    gl!.uniform1f(uniforms.time, elapsed);
    gl!.uniform1f(uniforms.music, music);
    const lens = (settings: TreeSettings): Vec3 => [
      settings.mirrors,
      settings.recursion,
      settings.phase,
    ];
    gl!.uniform3fv(uniforms.lens, lens(current.settings));
    gl!.uniform3fv(uniforms.nextLens, lens((next || current).settings));
    gl!.uniform1f(uniforms.dissolve, dissolve);
    gl!.drawArrays(gl!.TRIANGLES, 0, 3);
    gl!.disableVertexAttribArray(attributes.screen);
    buttonShader.render(elapsed - 12);
    renderCharacterGlitch(paused || reducedMotion.matches ? 0 : elapsed - 12);
    if (!paused && !document.hidden) frame = requestAnimationFrame(render);
  }
  const redraw = () => {
    cancelAnimationFrame(frame);
    last = 0;
    if (!document.hidden) frame = requestAnimationFrame(render);
  };
  const receive = (mesh: Float32Array) => {
    if (disposed || !pending) return;
    const request = pending;
    pending = null;
    // At most two GPU models exist. Clicks during a dissolve queue the newest
    // request instead of interrupting it with a visible jump or accumulating work.
    if (paused && request.manual) {
      gl.deleteBuffer(current.geometry);
      if (next) gl.deleteBuffer(next.geometry);
      current = uploadTree(mesh, request.settings);
      next = null;
      nextAt = elapsed + 9;
    } else {
      next = uploadTree(mesh, request.settings);
      fadeStart = elapsed;
    }
    if (paused && queued?.manual) {
      const latest = queued;
      queued = null;
      build(latest);
    }
    if (!paused || request.manual) redraw();
  };
  function build(request: BuildRequest) {
    pending = request;
    if (worker) worker.postMessage(request);
    else
      queueMicrotask(() => {
        // Keep the same asynchronous completion boundary as a worker. Completing
        // inside render would schedule a second animation loop on automatic changes.
        if (pending === request && !disposed)
          receive(treeMesh(request.settings, request.seed, request.compact));
      });
  }
  if (worker) {
    worker.onmessage = (event: MessageEvent<Float32Array>) =>
      receive(event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      worker?.terminate();
      worker = null;
      if (pending && !disposed)
        receive(treeMesh(pending.settings, pending.seed, pending.compact));
    };
  }
  regenerate = (manual = true) => {
    if (disposed) return;
    const request = {
      settings: { ...tree },
      seed,
      compact: innerWidth < 600,
      manual,
    };
    if (pending || (next && !paused)) queued = request;
    else {
      queued = null;
      build(request);
    }
  };
  const setPaused = (value: boolean) => {
    paused = value;
    document.body.dataset.motion = paused ? "paused" : "playing";
    motion.setAttribute("aria-pressed", String(paused));
    motion.setAttribute(
      "aria-label",
      paused ? "Play animation" : "Pause animation",
    );
    motion.title = paused ? "Play animation" : "Pause animation";
    redraw();
  };
  motion.hidden = false;
  setPaused(paused);
  motion.addEventListener("click", () => setPaused(!paused));
  reducedMotion.addEventListener("change", (e) => setPaused(e.matches));
  window.addEventListener(
    "pointermove",
    (e) => {
      x = (e.clientX / innerWidth) * 2 - 1;
      y = 1 - (e.clientY / innerHeight) * 2;
    },
    { passive: true },
  );
  window.addEventListener("resize", redraw);
  document.addEventListener("visibilitychange", redraw);
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    disposed = true;
    worker?.terminate();
    cancelAnimationFrame(frame);
    motion.hidden = true;
    fallback();
  });
  window.addEventListener("pagehide", () => {
    cancelAnimationFrame(frame);
  });
  window.addEventListener("pageshow", redraw);
}
try {
  start();
} catch {
  disposed = true;
  cancelAnimationFrame(frame);
  motion.hidden = true;
  fallback();
}
