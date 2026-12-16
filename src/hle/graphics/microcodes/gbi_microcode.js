/*global n64js*/

import { toString8, toString16, toString32 } from '../../../format.js';
import { Matrix4x4 } from '../../../graphics/Matrix4x4.js';
import { Vector3 } from '../../../graphics/Vector3.js';
import { fixed16FromFloat, fixed16ToFloat } from '../../fixed_point.js';
import * as logger from '../../../logger.js';
import { makeColorTextRGBA } from '../disassemble.js';
import * as gbi from '../gbi.js';
import { graphicsOptions } from '../graphics_options.js';
import * as shaders from '../shaders.js';
import { calcTileDimension } from '../tile.js';
import { TriangleBuffer } from "../triangle_buffer.js";

// Map to keep track of which render targets we've seen.
const kDebugColorImages = true;
let colorImages = new Map();

// Map to keep track of which warnings we've already shown.
const loggedWarnings = new Map();

export class GBIMicrocode {
  constructor(state, ramDV) {
    this.state = state;
    this.ramDV = ramDV;
    this.vertexStride = 2;

    // Version string for this microcode.
    // Set after creation.
    this.version = '';

    this.triangleBuffer = new TriangleBuffer(64);

    // A callback for when a loadUcode command is executed.
    this.onLoadUcodeHandler = null;

    this.gbiCommonCommands = new Map([
      [gbi.Commands.TextureRectangle, this.executeTexRect.bind(this)],
      [gbi.Commands.TextureRectangleFlip, this.executeTexRectFlip.bind(this)],
      [gbi.Commands.SyncLoad, this.executeRDPLoadSync.bind(this)],
      [gbi.Commands.SyncPipe, this.executeRDPPipeSync.bind(this)],
      [gbi.Commands.SyncTile, this.executeRDPTileSync.bind(this)],
      [gbi.Commands.SyncFull, this.executeRDPFullSync.bind(this)],
      [gbi.Commands.SetKeyGB, this.executeSetKeyGB.bind(this)],
      [gbi.Commands.SetKeyR, this.executeSetKeyR.bind(this)],
      [gbi.Commands.SetConvert, this.executeSetConvert.bind(this)],
      [gbi.Commands.SetScissor, this.executeSetScissor.bind(this)],
      [gbi.Commands.SetPrimDepth, this.executeSetPrimDepth.bind(this)],
      [gbi.Commands.SetOtherModes, this.executeSetRDPOtherMode.bind(this)],
      [gbi.Commands.LoadTLut, this.executeLoadTLut.bind(this)],
      [gbi.Commands.SetTileSize, this.executeSetTileSize.bind(this)],
      [gbi.Commands.LoadBlock, this.executeLoadBlock.bind(this)],
      [gbi.Commands.LoadTile, this.executeLoadTile.bind(this)],
      [gbi.Commands.SetTile, this.executeSetTile.bind(this)],
      [gbi.Commands.FillRectangle, this.executeFillRect.bind(this)],
      [gbi.Commands.SetFillColor, this.executeSetFillColor.bind(this)],
      [gbi.Commands.SetFogColor, this.executeSetFogColor.bind(this)],
      [gbi.Commands.SetBlendColor, this.executeSetBlendColor.bind(this)],
      [gbi.Commands.SetPrimColor, this.executeSetPrimColor.bind(this)],
      [gbi.Commands.SetEnvColor, this.executeSetEnvColor.bind(this)],
      [gbi.Commands.SetCombine, this.executeSetCombine.bind(this)],
      [gbi.Commands.SetTextureImage, this.executeSetTImg.bind(this)],
      [gbi.Commands.SetMaskImage, this.executeSetZImg.bind(this)],
      [gbi.Commands.SetColorImage, this.executeSetCImg.bind(this)],
    ]);
  }

  buildCommandTable() {
    const table = [];
    for (let i = 0; i < 256; ++i) {
      let fn = this.getHandler(i);
      if (!fn) {
        fn = this.executeUnknown.bind(this);
      }
      table.push(fn);
    }
    return table;
  }

  getHandler(command) {
    const fn = this.gbiCommonCommands.get(command);
    if (fn) {
      return fn;
    }
    return null;
  }

  onLoadUcode(fn) {
    this.onLoadUcodeHandler = fn;
  }

  executeUnknown(cmd0, cmd1) {
    this.warn(`Unknown display list op ${toString8(cmd0 >>> 24)}`, `cmd0 ${toString32(cmd0)}, cmd1 ${toString32(cmd1)}`);
  }

  warnUnimplemented(name) {
    this.warn(name, 'unimplemented');
  }

  /**
   * Logs a warning.
   * @param {string} msg A short string with the type of warning. This should be
   *    relative low cardinality so duplicates can be skipped.
   * @param {string} extra Extra information to display. This can be high cardinality.
   */
  warn(msg, extra) {
    if (loggedWarnings.get(msg)) {
      return;
    }
    loggedWarnings.set(msg, true);

    const fullMsg = (extra !== undefined) ? `${msg}: ${extra}` : msg;
    if (graphicsOptions.haltOnWarning) {
      this.hleHalt(fullMsg);
    } else {
      n64js.warn(fullMsg);
    }
  }

  loadMatrix(address, length) {
    const dv = new DataView(this.ramDV.buffer, this.ramDV.byteOffset + address, this.ramDV.byteLength - address);

    if (length != 64) {
      this.warn('Unusual matrix length', `${length}`);
    }

    // All signed 16.16 values are exactly representable in float64.
    const elements = new Float64Array(16);
    for (let i = 0; i < 4; ++i) {
      elements[4 * 0 + i] = fixed16ToFloat(dv.getInt16(i * 8 + 0) << 16 | dv.getUint16(i * 8 + 0 + 32));
      elements[4 * 1 + i] = fixed16ToFloat(dv.getInt16(i * 8 + 2) << 16 | dv.getUint16(i * 8 + 2 + 32));
      elements[4 * 2 + i] = fixed16ToFloat(dv.getInt16(i * 8 + 4) << 16 | dv.getUint16(i * 8 + 4 + 32));
      elements[4 * 3 + i] = fixed16ToFloat(dv.getInt16(i * 8 + 6) << 16 | dv.getUint16(i * 8 + 6 + 32));
    }

    return new Matrix4x4(elements);
  }

  previewMatrix(matrix) {
    const m = matrix.elems;
    const a = [m[0], m[1], m[2], m[3]];
    const b = [m[4], m[5], m[6], m[7]];
    const c = [m[8], m[9], m[10], m[11]];
    const d = [m[12], m[13], m[14], m[15]];
    return `<div><table class="matrix-table">
      <tr><td>${a.join('</td><td>')}</td></tr>
      <tr><td>${b.join('</td><td>')}</td></tr>
      <tr><td>${c.join('</td><td>')}</td></tr>
      <tr><td>${d.join('</td><td>')}</td></tr>
    </table></div>`;
  }

  insertMatrix(offset, value, recompute = true) {
    // RSP matrices store 16 integer halfwords followed by 16 fractions.
    if (offset > 0x3c || (offset & 3)) {
      this.warn('MoveWord Matrix invalid offset', toString16(offset));
      return;
    }
    const matrix = recompute ? this.state.getCombinedMatrix() : this.state.combinedMatrix;
    const first = (offset & 0x1f) >>> 1;
    for (let i = 0; i < 2; i++) {
      // Matrix4x4 transposes the N64's row-vector layout on load.
      const index = ((first + i) % 4) * 4 + ((first + i) >>> 2);
      const fixed = fixed16FromFloat(matrix.elems[index]) | 0;
      const half = i === 0 ? value >>> 16 : value & 0xffff;
      const updated = offset & 0x20 ? (fixed & 0xffff0000) | half : (half << 16) | (fixed & 0xffff);
      matrix.elems[index] = fixed16ToFloat(updated);
    }
  }

  branchZ(cmd0, cmd1, dis, inclusive, branchOnW = false) {
    const index = (cmd0 & 0xfff) / 2;
    const address = this.state.rdpSegmentAddress(this.state.rdpHalf1Cmd1);
    if (dis) {
      dis.text(`gsSPBranchLess${branchOnW ? 'W' : 'Z'}raw(${toString32(address)}, ${index}, ${toString32(cmd1)});`);
    }
    const vertex = this.state.projectedVertices[index];
    if (!vertex || !vertex.set) {
      this.warn('BranchZ invalid vertex', index);
      return;
    }
    // F3DEX1 uses BGTZ after subtraction; F3DEX2 uses BGEZ. Preserve
    // the RSP's signed 32-bit subtraction, including wraparound.
    const depth = branchOnW ? (Math.floor(vertex.pos.w) << 16) >> 16 : vertex.screenZ;
    const difference = (depth - cmd1) | 0;
    if (inclusive ? difference <= 0 : difference < 0) {
      this.state.branchDisplayList(address);
    }
  }

  loadViewport(address) {
    // Invert scale.y so that t.x + (y * s.x) produces a coord
    // at the bottom rather than the top of the viewport.
    // TODO: It's not clear to me if this is also done in microcode or if
    // it's specific to OpenGL screen space coords being different.
    const scale3 = new Vector3(
      +this.ramDV.getInt16(address + 0) / 4.0,
      -this.ramDV.getInt16(address + 2) / 4.0,
      +this.ramDV.getInt16(address + 4),
    );
    const trans3 = new Vector3(
      this.ramDV.getInt16(address + 8) / 4.0,
      this.ramDV.getInt16(address + 10) / 4.0,
      this.ramDV.getInt16(address + 12),
    );
    this.state.viewport.set(scale3, trans3);
  }

  previewViewport(address) {
    const scale = new Vector3(
      this.ramDV.getInt16(address + 0) / 4.0,
      this.ramDV.getInt16(address + 2) / 4.0,
      this.ramDV.getInt16(address + 4),
    );
    const trans = new Vector3(
      this.ramDV.getInt16(address + 8) / 4.0,
      this.ramDV.getInt16(address + 10) / 4.0,
      this.ramDV.getInt16(address + 12),
    );

    let result = '';
    result += `scale = (${scale.x}, ${scale.y}, ${scale.z}) `;
    result += `trans = (${trans.x}, ${trans.y}, ${trans.z}) `;
    return result;
  }

  loadLight(lightIdx, address) {
    if (lightIdx >= this.state.lights.length) {
      logger.log(`light index ${lightIdx} out of range`);
      return;
    }
    this.state.lights[lightIdx].color = makeRGBAFromRGBA32(this.ramDV.getUint32(address + 0));
    this.state.lights[lightIdx].dir = Vector3.create([
      this.ramDV.getInt8(address + 8),
      this.ramDV.getInt8(address + 9),
      this.ramDV.getInt8(address + 10)
    ]).normaliseInPlace();
  }

  moveWordLightColor(offset, value, stride) {
    const lightIdx = Math.floor(offset / stride);
    const field = offset % stride;
    // gSPLightColor writes RGB twice, at offsets 0 and 4. HLE keeps a
    // single colour for both copies; neither write changes the direction.
    // Other fields in the slot are not colour words.
    if (lightIdx >= this.state.lights.length || (field !== 0 && field !== 4)) {
      this.warn('MoveWord LightCol invalid offset', toString16(offset));
      return;
    }
    this.state.lights[lightIdx].color = makeRGBAFromRGBA32(value);
  }

  previewLight(address) {
    let result = '';
    result += `color = ${makeColorTextRGBA(this.ramDV.getUint32(address + 0))} `;
    result += `colorCopy = ${makeColorTextRGBA(this.ramDV.getUint32(address + 4))} `;
    const dir = Vector3.create([
      this.ramDV.getInt8(address + 8),
      this.ramDV.getInt8(address + 9),
      this.ramDV.getInt8(address + 10)
    ]).normaliseInPlace();
    result += `norm = (${dir.x}, ${dir.y}, ${dir.z})`;
    return result;
  }

  loadVertices(v0, n, address, dis) {
    const light = this.state.geometryMode.lighting;
    const texgen = this.state.geometryMode.textureGen;
    const texgenlin = this.state.geometryMode.textureGenLinear;
    const dv = new DataView(this.ramDV.buffer, address);

    if (dis) {
      this.previewVertex(v0, n, dv, dis, light);
    }

    if (v0 + n > this.state.projectedVertices.length) {
      this.warn('Too many verts');
      return;
    }

    const mvmtx = this.state.modelview[this.state.modelview.length - 1];
    const wvp = this.state.getCombinedMatrix();

    // Texture coords are provided in 11.5 fixed point format, so divide by 32 here to normalise
    const scaleS = this.state.texture.scaleS / 32.0;
    const scaleT = this.state.texture.scaleT / 32.0;

    const xyz = new Vector3();
    const normal = new Vector3();
    const transformedNormal = new Vector3();

    const viTransform = this.renderer.nativeTransform.viTransform;
    const vpTransform = this.state.viewport.transform;
    const fog = this.state.geometryMode.fog ? this.state.fogParameters : null;

    const vtxStride = 16;

    for (let i = 0; i < n; ++i) {
      const vtxBase = i * vtxStride;
      const vertex = this.state.projectedVertices[v0 + i];

      vertex.set = true;

      xyz.x = dv.getInt16(vtxBase + 0);
      xyz.y = dv.getInt16(vtxBase + 2);
      xyz.z = dv.getInt16(vtxBase + 4);
      //const w = dv.getInt16(vtxBase + 6);
      vertex.u = dv.getInt16(vtxBase + 8) * scaleS;
      vertex.v = dv.getInt16(vtxBase + 10) * scaleT;
      // Load as little-endian (ABGR) for convenience.
      vertex.color = dv.getUint32(vtxBase + 12, true);

      if (light) {
        this.unpackNormal(normal, vertex.color);
        mvmtx.transformNormal(normal, transformedNormal);
        transformedNormal.normaliseInPlace();

        vertex.color = this.calculateLighting(transformedNormal, 255);
        if (texgen) {
          if (texgenlin) {
            vertex.calculateLinearUV(transformedNormal);
          } else {
            vertex.calculateSphericalUV(transformedNormal);
          }
        }
      }

      // Fog replaces shade alpha after lighting, while vertices are loaded.
      // Later fog/geometry state changes must not rewrite the vertex cache.
      this.projectInPlace(vertex, xyz, wvp, vpTransform, viTransform, fog);
    }
  }

  executeModifyVertex(cmd0, cmd1, dis) {
    const vtx = (cmd0 >>> 1) & 0x7fff;
    const offset = (cmd0 >>> 16) & 0xff;
    this.modifyVertex(vtx, offset, cmd1, dis);
  }

  modifyVertex(vtx, offset, value, dis) {
    if (dis) {
      dis.text(`gsSPModifyVertex(${vtx},${gbi.ModifyVtx.nameOf(offset)},${toString32(value)});`);
    }

    // Cures crash after swinging in Mario Golf
    if (vtx >= this.state.projectedVertices.length) {
      this.warn('crazy vertex index', vtx);
      return;
    }

    const vertex = this.state.projectedVertices[vtx];

    switch (offset) {
      case gbi.ModifyVtx.G_MWO_POINT_RGBA:
        // Post-transform RGBA: store as ABGR, without rerunning lighting or fog.
        vertex.color = ((value >>> 24) | ((value >>> 8) & 0x0000ff00) |
          ((value << 8) & 0x00ff0000) | (value << 24)) >>> 0;
        break;

      case gbi.ModifyVtx.G_MWO_POINT_ST:
        {
          // ModifyVertex writes post-transform coordinates: signed s10.5,
          // already scaled by the caller (unlike a regular vertex load).
          const u = (value >> 16);
          const v = ((value & 0xffff) << 16) >> 16;
          vertex.set = true;
          vertex.u = u / 32.0;
          vertex.v = v / 32.0;
        }
        break;

      case gbi.ModifyVtx.G_MWO_POINT_XYSCREEN:
        {
          // Signed s13.2 framebuffer coordinates, with Y increasing downward.
          // The viewport has already been applied by the caller. Undo only
          // the VI mapping and retain W for perspective-correct interpolation.
          const screenX = (value >> 16) / 4.0;
          const screenY = ((value << 16) >> 16) / 4.0;
          const viTransform = this.renderer.nativeTransform.viTransform;
          vertex.pos.x = (screenX - viTransform.trans.x) * vertex.pos.w / viTransform.scale.x;
          vertex.pos.y = (screenY - viTransform.trans.y) * vertex.pos.w / viTransform.scale.y;
        }
        break;

      case gbi.ModifyVtx.G_MWO_POINT_ZSCREEN:
        {
          // Screen Z is unsigned 16.16, already transformed by the viewport.
          // Undo only the VI mapping, retaining W for the perspective divide.
          const screenZ = fixed16ToFloat(value >>> 0);
          vertex.screenZ = value | 0;
          const viTransform = this.renderer.nativeTransform.viTransform;
          vertex.pos.z = (screenZ - viTransform.trans.z) * vertex.pos.w / viTransform.scale.z;
        }
        break;

      default:
        this.warnUnimplemented('modifyVtx');
        break;
    }
  }

  projectInPlace(vertex, xyz, wvp, vpTransform, viTransform, fog = null) {
    const pos = vertex.pos;
    wvp.transformPoint(xyz, pos);

    if (fog) {
      vertex.color = (vertex.color & 0x00ffffff) | (fog.calculateAlpha(pos.z, pos.w) << 24);
    }

    vertex.clipFlags = this.calculateClipFlags(pos);

    // Apply the viewport and inverse VI transform in homogeneous coordinates.
    // Dividing by w and multiplying back produces NaNs at the eye plane
    // (w = 0), and can overflow for small w before WebGL clips the triangle.
    const w = pos.w;
    const scale = vpTransform.scale;
    const trans = vpTransform.trans;
    const viScale = viTransform.scale;
    const viTrans = viTransform.trans;
    // Retain depth independently of the renderer's float32 coordinates and
    // subsequent viewport changes. HLE still uses floating-point projection;
    // bound its result to the RSP's nonnegative signed screen-depth range.
    const screenZ = fixed16FromFloat(pos.z / w * scale.z + trans.z);
    vertex.screenZ = Math.max(0, Math.min(0x7fffffff, screenZ)) | 0;
    pos.x = (pos.x * scale.x + w * (trans.x - viTrans.x)) / viScale.x;
    pos.y = (pos.y * scale.y + w * (trans.y - viTrans.y)) / viScale.y;
    pos.z = (pos.z * scale.z + w * (trans.z - viTrans.z)) / viScale.z;
  }

  calculateClipFlags(projected) {
    let flags = 0;

    if (projected.x < -projected.w) {
      flags |= gbi.X_POS;
    } else if (projected.x > projected.w) {
      flags |= gbi.X_NEG;
    }

    if (projected.y < -projected.w) {
      flags |= gbi.Y_POS;
    } else if (projected.y > projected.w) {
      flags |= gbi.Y_NEG;
    }

    if (projected.z < -projected.w) {
      flags |= gbi.Z_POS;
    } else if (projected.z > projected.w) {
      flags |= gbi.Z_NEG;
    }

    return flags;
  }

  unpackNormal(normal, packedNorm) {
    // Extract as s8.
    normal.x = (packedNorm << 24) >> 24;
    normal.y = (packedNorm << 16) >> 24;
    normal.z = (packedNorm << 8) >> 24;
  }

  calculateLighting(normal, alpha) {
    const numLights = this.state.numLights;
    let r = this.state.lights[numLights].color.r;
    let g = this.state.lights[numLights].color.g;
    let b = this.state.lights[numLights].color.b;

    for (let l = 0; l < numLights; ++l) {
      const light = this.state.lights[l];
      const d = normal.dot(light.dir);
      if (d > 0.0) {
        r += light.color.r * d;
        g += light.color.g * d;
        b += light.color.b * d;
      }
    }

    r = Math.min(r, 1.0) * 255.0;
    g = Math.min(g, 1.0) * 255.0;
    b = Math.min(b, 1.0) * 255.0;

    return (alpha << 24) | (b << 16) | (g << 8) | r;
  }

  previewVertex(v0, n, dv, dis, light) {
    const cols = ['#', 'x', 'y', 'z', '?', 'u', 'v', light ? 'norm' : 'rgba'];

    let tip = '';
    tip += '<table class="vertex-table">';
    tip += `<tr><th>${cols.join('</th><th>')}</th></tr>\n`;

    for (let i = 0; i < n; ++i) {
      const base = i * 16;
      const normOrCol = light ? `${dv.getInt8(base + 12)},${dv.getInt8(base + 13)},${dv.getInt8(base + 14)}` : makeColorTextRGBA(dv.getUint32(base + 12));

      const v = [
        v0 + i,
        dv.getInt16(base + 0), // x
        dv.getInt16(base + 2), // y
        dv.getInt16(base + 4), // z
        dv.getInt16(base + 6), // ?
        dv.getInt16(base + 8), // u
        dv.getInt16(base + 10), // v
        normOrCol, // norm or rgba
      ];

      tip += `<tr><td>${v.join('</td><td>')}</td></tr>\n`;
    }
    tip += '</table>';
    dis.tip(tip);
  }

  executeNoop(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsDPNoOp();');
    }
  }

  executeSpNoop(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsSPNoOp();');
    }
  }

  executeLoadUcode(cmd0, cmd1, dis) {
    const codeAddr = cmd1 & 0x00ff_fffff;
    const codeSize = 0x1000;
    const codeDataAddr = this.state.rdpHalf1Cmd1;
    const codeDataSize = (cmd0 & 0xFFFF) + 1;

    let name = '?';
    if (this.onLoadUcodeHandler) {
      const microcode = this.onLoadUcodeHandler(codeAddr, codeSize, codeDataAddr, codeDataSize);
      // Ensure the new microcode instance has the same handler.
      // TODO: is there a less hacky way to do this?
      microcode.onLoadUcode(this.onLoadUcodeHandler);
      name = microcode.version;
    } else {
      this.warn('No loadUcodeHandler set!');
    }

    if (dis) {
      dis.text(`gsSPLoadUCode(${toString32(codeAddr)}, ${codeSize}, ${toString32(codeDataAddr)} ${codeDataSize}); // ${name}`);
    }
  }

  executeRDPHalf1(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsImmp1(G_RDPHALF_1, ${toString32(cmd1)});`);
    }
    this.state.rdpHalf1Cmd1 = cmd1;
  }

  executeRDPHalf2(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsImmp1(G_RDPHALF_2, ${toString32(cmd1)});`);
    }
    this.state.rdpHalf2Cmd1 = cmd1;
  }

  executeRDPLoadSync(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsDPLoadSync();');
    }
  }

  executeRDPPipeSync(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsDPPipeSync();');
    }
  }

  executeRDPTileSync(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsDPTileSync();');
    }
  }

  executeRDPFullSync(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsDPFullSync();');
    } else {
      this.state.onFullSync?.();
    }
  }

  executeSetKeyGB(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsDPSetKeyGB(???);');
    }
  }

  executeSetKeyR(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsDPSetKeyR(???);');
    }
  }

  executeSetConvert(cmd0, cmd1, dis) {
    const k = this.state.convert;
    k[0] = (cmd0 << 10) >> 23;
    k[1] = (cmd0 << 19) >> 23;
    k[2] = (((cmd0 & 15) << 5 | (cmd1 >>> 27)) << 23) >> 23;
    k[3] = (cmd1 << 5) >> 23;
    k[4] = (cmd1 << 14) >> 23;
    k[5] = (cmd1 << 23) >> 23;
    if (dis) {
      dis.text(`gsDPSetConvert(${k.join(', ')});`);
    }
  }

  executeSetScissor(cmd0, cmd1, dis) {
    const x0 = ((cmd0 >>> 12) & 0xfff) / 4.0;
    const y0 = ((cmd0 >>> 0) & 0xfff) / 4.0;
    const x1 = ((cmd1 >>> 12) & 0xfff) / 4.0;
    const y1 = ((cmd1 >>> 0) & 0xfff) / 4.0;
    const mode = (cmd1 >>> 24) & 0x2;

    if (dis) {
      dis.text(`gsDPSetScissor(${gbi.ScissorMode.nameOf(mode)}, ${x0}, ${y0}, ${x1}, ${y1});`);
    }

    this.state.scissor.x0 = x0;
    this.state.scissor.y0 = y0;
    this.state.scissor.x1 = x1;
    this.state.scissor.y1 = y1;
    this.state.scissor.mode = mode;
  }

  executeSetRDPOtherMode(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsDPSetOtherMode(${toString32(cmd0)}, ${toString32(cmd1)}); // TODO: fix formatting`);
    }

    this.state.rdpOtherModeH = cmd0;
    this.state.rdpOtherModeL = cmd1;
  }

  executeSetTile(cmd0, cmd1, dis) {
    const format = (cmd0 >>> 21) & 0x7;
    const size = (cmd0 >>> 19) & 0x3;
    //const pad0 = (cmd0 >>> 18) & 0x1;
    const line = (cmd0 >>> 9) & 0x1ff;
    const tmem = (cmd0 >>> 0) & 0x1ff;

    //const pad1 = (cmd1 >>> 27) & 0x1f;
    const tileIdx = (cmd1 >>> 24) & 0x7;
    const palette = (cmd1 >>> 20) & 0xf;

    const cmT = (cmd1 >>> 18) & 0x3;
    const maskT = (cmd1 >>> 14) & 0xf;
    const shiftT = (cmd1 >>> 10) & 0xf;

    const cmS = (cmd1 >>> 8) & 0x3;
    const maskS = (cmd1 >>> 4) & 0xf;
    const shiftS = (cmd1 >>> 0) & 0xf;

    this.setTile({ tileIdx, format, size, line, tmem, palette, cmS, maskS, shiftS, cmT, maskT, shiftT }, dis);
  }

  setTile({ tileIdx, format, size, line, tmem, palette, cmS, maskS, shiftS, cmT, maskT, shiftT }, dis) {
    const tile = this.state.tiles[tileIdx];
    tile.set(format, size, line, tmem, palette, cmS, maskS, shiftS, cmT, maskT, shiftT);

    if (dis) {
      const fmtText = gbi.ImageFormat.nameOf(format);
      const sizeText = gbi.ImageSize.nameOf(size);
      const tileText = gbi.getTileText(tileIdx);
      const cmsText = gbi.getClampMirrorWrapText(cmS);
      const cmtText = gbi.getClampMirrorWrapText(cmT);

      dis.text(`gsDPSetTile(${fmtText}, ${sizeText}, ${line}, ${tmem}, ${tileText}, ${palette}, ${cmtText}, ${maskT}, ${shiftT}, ${cmsText}, ${maskS}, ${shiftS});`);
    }
  }

  executeSetTileSize(cmd0, cmd1, dis) {
    const uls = (cmd0 >>> 12) & 0xfff;
    const ult = (cmd0 >>> 0) & 0xfff;
    const tileIdx = (cmd1 >>> 24) & 0x7;
    const lrs = (cmd1 >>> 12) & 0xfff;
    const lrt = (cmd1 >>> 0) & 0xfff;

    this.setTileSize(tileIdx, uls, ult, lrs, lrt, dis);
  }

  // Bounds retain the RDP's unsigned 10.2 fixed-point units.
  setTileSize(tileIdx, uls, ult, lrs, lrt, dis) {
    const tile = this.state.tiles[tileIdx];
    tile.setSize(uls, ult, lrs, lrt);

    if (dis) {
      const tt = gbi.getTileText(tileIdx);
      dis.text(`gsDPSetTileSize(${tt}, ${tile.left}, ${tile.top}, ${tile.right}, ${tile.bottom});`);
      dis.tip(`size (${tile.width} x ${tile.height}), unmasked (${tile.unmaskedWidth} x ${tile.unmaskedHeight})`);
    }
  }

  executeSetFillColor(cmd0, cmd1, dis) {
    if (dis) {
      // Can be 16 or 32 bit
      dis.text(`gsDPSetFillColor(${dis.rgba8888(cmd1)}); // hi as 5551 = ${dis.rgba5551(cmd1 >>> 16)}, lo as 5551 = ${dis.rgba5551(cmd1 & 0xffff)} `);
    }
    this.state.fillColor = cmd1;
  }

  executeSetFogColor(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsDPSetFogColor(${dis.rgba8888(cmd1)});`);
    }
    this.state.fogColor = cmd1;
  }

  executeSetBlendColor(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsDPSetBlendColor(${dis.rgba8888(cmd1)});`);
    }
    this.state.blendColor = cmd1;
  }

  executeSetPrimColor(cmd0, cmd1, dis) {
    if (dis) {
      const m = (cmd0 >>> 8) & 0xff;
      const l = (cmd0 >>> 0) & 0xff;
      dis.text(`gsDPSetPrimColor(${m}, ${l}, ${dis.rgba8888(cmd1)});`);
    }
    // Minimum LOD level is not yet used by texture LOD selection.
    this.state.primColor = cmd1;
    this.state.primLodFrac = cmd0 & 0xff;
  }

  executeSetPrimDepth(cmd0, cmd1, dis) {
    const z = (cmd1 >>> 16) & 0xffff;
    const dz = (cmd1) & 0xffff;
    if (dis) {
      dis.text(`gsDPSetPrimDepth(${z},${dz});`);
    }

    // The RDP ignores Z's high bit; delta Z uses all 16 bits. Keep the
    // register values independent of the RSP viewport and vertex matrices.
    this.state.primDepth = z & 0x7fff;
    this.state.primDeltaZ = dz;
  }

  executeSetEnvColor(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsDPSetEnvColor(${dis.rgba8888(cmd1)});`);
    }
    this.state.envColor = cmd1;
  }

  executeSetCombine(cmd0, cmd1, dis) {
    if (dis) {
      const mux0 = cmd0 & 0x00ffffff;
      const mux1 = cmd1;
      const decoded = shaders.getCombinerText(mux0, mux1);

      dis.text(`gsDPSetCombine(${toString32(mux0)}, ${toString32(mux1)});\n${decoded}`);
    }

    this.state.combine.hi = cmd0 & 0x00ffffff;
    this.state.combine.lo = cmd1;
  }

  executeSetTImg(cmd0, cmd1, dis) {
    const format = (cmd0 >>> 21) & 0x7;
    const size = (cmd0 >>> 19) & 0x3;
    const width = ((cmd0 >>> 0) & 0xfff) + 1;
    const address = this.state.rdpSegmentAddress(cmd1);

    this.setTextureImage(format, size, width, address, dis);
  }

  // address is already resolved from the command's segmented address.
  setTextureImage(format, size, width, address, dis) {
    if (dis) {
      dis.text(`gsDPSetTextureImage(${gbi.ImageFormat.nameOf(format)}, ${gbi.ImageSize.nameOf(size)}, ${width}, ${toString32(address)});`);
    }

    this.state.textureImage.set(format, size, width, address)
  }

  executeSetZImg(cmd0, cmd1, dis) {
    const address = this.state.rdpSegmentAddress(cmd1);

    if (dis) {
      dis.text(`gsDPSetDepthImage(${toString32(address)});`);
    }

    this.state.depthImage.address = address;
  }

  executeSetCImg(cmd0, cmd1, dis) {
    const format = (cmd0 >>> 21) & 0x7;
    const size = (cmd0 >>> 19) & 0x3;
    const width = ((cmd0 >>> 0) & 0xfff) + 1;
    const address = this.state.rdpSegmentAddress(cmd1);

    if (dis) {
      dis.text(`gsDPSetColorImage(${gbi.ImageFormat.nameOf(format)}, ${gbi.ImageSize.nameOf(size)}, ${width}, ${toString32(address)});`);
    }

    this.state.colorImage = {
      format: format,
      size: size,
      width: width,
      address: address
    };

    this.renderer?.setColorImage?.(this.state.colorImage);

    const hardware = n64js.hardware();
    hardware.timeline.addEvent(`SetColorImage ${toString32(address)}`);

    if (kDebugColorImages && !colorImages.get(address)) {
      logger.log(`Setting colorImage to ${toString32(address)}, ${width}, size ${gbi.ImageSize.nameOf(size)}, format ${gbi.ImageFormat.nameOf(format)}`);
      colorImages.set(address, true);
    }
  }

  executeLoadBlock(cmd0, cmd1, dis) {
    const tileIdx = (cmd1 >>> 24) & 0x7;
    const uls = (cmd0 >>> 12) & 0xfff;
    const ult = (cmd0 >>> 0) & 0xfff;
    const lrs = (cmd1 >>> 12) & 0xfff;
    const dxt = (cmd1 >>> 0) & 0xfff;

    this.loadBlock(tileIdx, uls, ult, lrs, dxt, dis);
  }

  // Preserve LoadBlock's encoded coordinate/count and dxt units.
  loadBlock(tileIdx, uls, ult, lrs, dxt, dis) {
    if (dis) {
      const tt = gbi.getTileText(tileIdx);
      dis.text(`gsDPLoadBlock(${tt}, ${uls}, ${ult}, ${lrs}, ${dxt});`);
    }

    const ti = this.state.textureImage;
    const tile = this.state.tiles[tileIdx];
    this.renderer?.syncFramebufferToRAM?.(ti.calcAddress((uls << 20) >> 20, ult & 0x3ff) & 0xffffff, this.ramDV);
    tile.setSize(uls, ult, lrs, dxt);
    this.state.tmem.loadBlock(ti, tile, dis);
  }

  executeLoadTile(cmd0, cmd1, dis) {
    const tileIdx = (cmd1 >>> 24) & 0x7;
    const uls = (cmd0 >>> 12) & 0xfff;
    const ult = (cmd0 >>> 0) & 0xfff;
    const lrs = (cmd1 >>> 12) & 0xfff;
    const lrt = (cmd1 >>> 0) & 0xfff;

    if (dis) {
      const tt = gbi.getTileText(tileIdx);
      dis.text(`gsDPLoadTile(${tt}, ${uls / 4}, ${ult / 4}, ${lrs / 4}, ${lrt / 4});`);
    }

    const ti = this.state.textureImage;
    const tile = this.state.tiles[tileIdx];
    this.renderer?.syncFramebufferToRAM?.(ti.calcAddress(uls >>> 2, ult >>> 2), this.ramDV);
    tile.setSize(uls, ult, lrs, lrt);
    this.state.tmem.loadTile(ti, tile, dis);
  }

  executeLoadTLut(cmd0, cmd1, dis) {
    const tileIdx = (cmd1 >>> 24) & 0x7;
    const uls = (cmd0 >>> 12) & 0xfff;
    const ult = (cmd0 >>> 0) & 0xfff;
    const lrs = (cmd1 >>> 12) & 0xfff;
    const lrt = (cmd1 >>> 0) & 0xfff;

    if (dis) {
      const tt = gbi.getTileText(tileIdx);
      dis.text(`gsDPLoadTLUTCmd(${tt}, ${calcTileDimension(lrs, uls)}); //${uls}, ${ult}, ${lrs}, ${lrt}`);
    }

    const ti = this.state.textureImage;
    const tile = this.state.tiles[tileIdx];
    this.renderer?.syncFramebufferToRAM?.(ti.calcAddress(uls >>> 2, ult >>> 2), this.ramDV);
    tile.setSize(uls, ult, lrs, lrt);
    this.state.tmem.loadTLUT(ti, tile, dis);
  }

  executeFillRect(cmd0, cmd1, dis) {
    const cycleType = this.state.getCycleType();
    const fillOrCopy = cycleType === gbi.CycleType.G_CYC_FILL || cycleType === gbi.CycleType.G_CYC_COPY;
    // FILL and COPY modes ignore fractional coordinates and include the lower-right pixel.
    // 1CYCLE and 2CYCLE modes retain 10.2 fractional bounds and run the combiner/blender.
    const rawX0 = (cmd1 >>> 12) & 0xfff;
    const rawY0 = cmd1 & 0xfff;
    const rawX1 = (cmd0 >>> 12) & 0xfff;
    const rawY1 = cmd0 & 0xfff;
    const x0 = fillOrCopy ? rawX0 >>> 2 : rawX0 / 4.0;
    const y0 = fillOrCopy ? rawY0 >>> 2 : rawY0 / 4.0;
    let x1 = fillOrCopy ? rawX1 >>> 2 : rawX1 / 4.0;
    let y1 = fillOrCopy ? rawY1 >>> 2 : rawY1 / 4.0;

    if (dis) {
      dis.text(`gsDPFillRectangle(${x0}, ${y0}, ${x1}, ${y1});`);
    }

    if (this.state.depthImage.address == this.state.colorImage.address) {
      // TODO: should use depth source.
      // const depthSourcePrim = (this.state.rdpOtherModeL & gbi.DepthSource.G_ZS_PRIM) !== 0;
      // const depth = depthSourcePrim ? this.state.primDepth : 0.0;
      this.renderer.clearDepth(1.0);
      return;
    }

    if (!fillOrCopy) {
      this.renderer.fillRect(x0, y0, x1, y1, null);
      return;
    }

    x1 += 1;
    y1 += 1;
    const color = this.state.colorImage.size === gbi.ImageSize.G_IM_SIZ_16b
      ? makeRGBAFromRGBA16(this.state.fillColor & 0xffff)
      : makeRGBAFromRGBA32(this.state.fillColor);

    if (cycleType === gbi.CycleType.G_CYC_FILL) {
      // Clear whole screen in one?
      const w = x1 - x0;
      const h = y1 - y0;
      if (w === this.renderer.nativeTransform.viWidth && h === this.renderer.nativeTransform.viHeight) {
        this.renderer.clearColor(color);
        return;
      }
    }

    this.renderer.fillRect(x0, y0, x1, y1, color);
  }

  readTexRectParams() {
    // Older microcodes use different encodings for the parameter words.
    this.state.nextCommand();
    const cmd2 = this.state.cmd1;
    this.state.nextCommand();
    return [cmd2, this.state.cmd1];
  }

  executeTexRect(cmd0, cmd1, dis) {
    const params = this.readTexRectParams(dis);
    if (!params) {
      return;
    }
    const [cmd2, cmd3] = params;

    this.rdpTexRect(cmd0, cmd1, cmd2, cmd3, dis, false);
  }

  rdpTexRect(cmd0, cmd1, cmd2, cmd3, dis, flip) {
    let xh = ((cmd0 >>> 12) & 0xfff) / 4.0;
    let yh = ((cmd0 >>> 0) & 0xfff) / 4.0;
    const tileIdx = (cmd1 >>> 24) & 0x7;
    const xl = ((cmd1 >>> 12) & 0xfff) / 4.0;
    const yl = ((cmd1 >>> 0) & 0xfff) / 4.0;
    const s0 = (cmd2 >> 16) / 32.0;
    const t0 = ((cmd2 << 16) >> 16) / 32.0;
    // NB - signed value
    let dsdx = ((cmd3 | 0) >> 16) / 1024.0;
    const dtdy = ((cmd3 << 16) >> 16) / 1024.0;

    const cycleType = this.state.getCycleType();

    // In copy mode 4 pixels are copied at once.
    if (cycleType === gbi.CycleType.G_CYC_COPY) {
      dsdx *= 0.25;
    }

    // In Fill/Copy mode the coordinates are inclusive (i.e. add 1.0f to the w/h)
    if (cycleType === gbi.CycleType.G_CYC_COPY ||
      cycleType === gbi.CycleType.G_CYC_FILL) {
      xh += 1.0;
      yh += 1.0;
    }

    // When flipped, S/T advance along opposite screen dimensions.
    // The renderer samples the command's S/T at the first native pixel, even
    // for negative derivatives.
    const s1 = s0 + dsdx * (flip ? (yh - yl) : (xh - xl));
    const t1 = t0 + dtdy * (flip ? (xh - xl) : (yh - yl));

    if (dis) {
      const tt = gbi.getTileText(tileIdx);
      const name = flip ? 'gsSPTextureRectangleFlip' : 'gsSPTextureRectangle';
      dis.text(`${name}(${xl},${yl},${xh},${yh},${tt},${s0},${t0},${dsdx},${dtdy});`);
      dis.tip(`cmd2 = ${toString32(cmd2)}, cmd3 = ${toString32(cmd3)}`);
      dis.tip(`st0 = (${s0}, ${t0}) st1 = (${s1}, ${t1})`);
    }

    this.renderer.texRect(tileIdx, xl, yl, xh, yh, s0, t0, s1, t1, flip);
  }

  executeTexRectFlip(cmd0, cmd1, dis) {
    const params = this.readTexRectParams(dis);
    if (!params) {
      return;
    }
    const [cmd2, cmd3] = params;

    this.rdpTexRect(cmd0, cmd1, cmd2, cmd3, dis, true);
  }

  executeDL(cmd0, cmd1, dis) {
    const param = (cmd0 >>> 16) & 0xff;
    const address = this.state.rdpSegmentAddress(cmd1);

    if (dis) {
      const fn = (param === gbi.G_DL_PUSH) ? 'gsSPDisplayList' : 'gsSPBranchList';
      dis.text(`${fn}(<span class="dl-branch">${toString32(address)}</span>);`);
    }

    if (param === gbi.G_DL_PUSH) {
      this.state.pushDisplayList(address);
    } else {
      this.state.branchDisplayList(address);
    }
  }

  executeEndDL(cmd0, cmd1, dis) {
    if (dis) {
      dis.text('gsSPEndDisplayList();');
    }
    this.state.endDisplayList();
  }

  executeCullDL(cmd0, cmd1, dis) {
    const begin = (cmd0 & 0xffff) >>> 1;
    const end = (cmd1 & 0xffff) >>> 1;
    const result = this.testClipFlags(begin, end);

    if (dis) {
      dis.text(`gSPCullDisplayList(${begin}, ${end}); // ${result ? 'continue' : 'end'}`);
    }

    if (!result) {
      this.state.endDisplayList();
    }
  }

  /**
   * Tests clip flags in the specified range.
   * @param {number} begin The first vertex to test.
   * @param {number} end The last vertex to test.
   * @returns {boolean} Whether the test passed and the current display list should continue.
   */
  testClipFlags(begin, end) {
    if (end <= begin) {
      this.warn('begin and end vertices for testClipFlags are inverted or empty');
      return true;
    }

    if (end >= this.state.projectedVertices.length) {
      this.warn('end vertex for testClipFlags is out of bounds');
      return true;
    }

    // And all the flags together.
    let flags = ~0;
    for (let i = begin; i <= end; i++) {
      flags &= this.state.projectedVertices[i].clipFlags;
    }
    // If any bit is still set it means all the verts were on the same side of the frustum.
    return flags == 0;
  }

  calcTextureScale(v) {
    if (v === 0 || v === 0xffff) {
      return 1.0;
    }
    return fixed16ToFloat(v);
  }
}

function makeRGBAFromRGBA16(col) {
  return {
    'r': ((col >>> 11) & 0x1f) / 31.0,
    'g': ((col >>> 6) & 0x1f) / 31.0,
    'b': ((col >>> 1) & 0x1f) / 31.0,
    'a': ((col >>> 0) & 0x1) / 1.0,
  };
}

function makeRGBAFromRGBA32(col) {
  return {
    'r': ((col >>> 24) & 0xff) / 255.0,
    'g': ((col >>> 16) & 0xff) / 255.0,
    'b': ((col >>> 8) & 0xff) / 255.0,
    'a': ((col >>> 0) & 0xff) / 255.0,
  };
}
