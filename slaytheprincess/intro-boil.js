import source from './intro-boil-source.js?v=16';

const vertexSource = `
 attribute vec2 corner;
 uniform vec4 rect;
 varying vec2 v_tex_coord;
 void main() {
  vec2 position = rect.xy + corner * rect.zw;
  gl_Position = vec4(position.x * 2.0 - 1.0, 1.0 - position.y * 2.0, 0.0, 1.0);
  v_tex_coord = corner;
 }
`;

function compile(gl, kind, sourceCode) {
 const shader = gl.createShader(kind);
 gl.shaderSource(shader, sourceCode);
 gl.compileShader(shader);
 if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
 const error = gl.getShaderInfoLog(shader);
 gl.deleteShader(shader);
 throw Error(error || 'Opening shader failed to compile');
}

export function createBoil(anchor, visibility, onError) {
 const canvas = document.createElement('canvas');
 canvas.className = 'intro-boil';
 canvas.setAttribute('aria-hidden', 'true');
 canvas.width = anchor.width;
 canvas.height = anchor.height;
 canvas.hidden = true;
 const gl = canvas.getContext('webgl', {alpha:false, antialias:false, depth:false, stencil:false});
 if (!gl) return null;

 const program = gl.createProgram();
 const shaders = [];
 let geometry;
 try {
  shaders.push(compile(gl, gl.VERTEX_SHADER, vertexSource));
  shaders.push(compile(gl, gl.FRAGMENT_SHADER, source.fragment));
  for (const shader of shaders) gl.attachShader(program, shader);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
   throw Error(gl.getProgramInfoLog(program) || 'Opening shader failed to link');
  }
  gl.useProgram(program);
  geometry = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, geometry);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0,0,1,0,0,1,1,1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'corner');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
 } catch (error) {
  gl.deleteProgram(program);
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  throw error;
 } finally {
  for (const shader of shaders) gl.deleteShader(shader);
 }
 const uniforms = Object.fromEntries(
  ['rect','u_time','u_viewport',...Object.keys(source.parameters.distortion)]
   .map(name => [name,gl.getUniformLocation(program, name)]));
 const interval = 1000 * source.parameters.distortion.u_frame / 24;
 let layers = [];
 let activeEntries;
 let timer;
 let lost = false;

 function draw() {
  clearTimeout(timer);
  if (lost || !layers.length || document.hidden || !visibility()) {
   canvas.hidden = true;
   return;
  }
  const time = performance.now();
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.uniform4f(uniforms.u_viewport, 0, 0, canvas.width, canvas.height);
  gl.uniform1f(uniforms.u_time, time / 1000);
  for (const {texture, rect, transform} of layers) {
   gl.bindTexture(gl.TEXTURE_2D, texture);
   gl.uniform4f(uniforms.rect, ...rect);
   for (const [name,value] of Object.entries(source.parameters[transform])) {
    gl.uniform1f(uniforms[name], value);
   }
   gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  canvas.hidden = false;
  timer = setTimeout(draw, interval - time % interval + 1);
 }

 function releaseTextures() {
  for (const {texture} of layers) gl.deleteTexture(texture);
  layers = [];
 }

 function contextLost() {
  lost = true;
  draw();
  onError('Opening WebGL context lost');
 }

 canvas.addEventListener('webglcontextlost', contextLost);
 document.addEventListener('visibilitychange', draw);
 anchor.after(canvas);
 return {
  show(entries) {
   if (lost) return;
   if (entries === activeEntries) {
    draw();
    return;
   }
   releaseTextures();
   activeEntries = entries;
   for (const {image, rect, transform} of entries) {
    const texture = gl.createTexture();
    layers.push({texture, rect, transform});
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
   }
   draw();
  },
  refresh:draw,
  stop() {
   clearTimeout(timer);
   document.removeEventListener('visibilitychange', draw);
   canvas.removeEventListener('webglcontextlost', contextLost);
   releaseTextures();
   gl.deleteBuffer(geometry);
   gl.deleteProgram(program);
   gl.getExtension('WEBGL_lose_context')?.loseContext();
   canvas.remove();
  }
 };
}
