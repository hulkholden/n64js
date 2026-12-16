import { toString32 } from "../../../format.js";
import { Vector3 } from "../../../graphics/Vector3.js";
import * as rdp from "../../../lle/rdp.js";
import * as gbi1 from './gbi1_constants.js';
import * as rdpdis from "../disassemble_rdp.js";
import { RDPGraphics } from "../rdp_graphics.js";
import { GBI1 } from "./gbi1.js";

const G_GBI0_RESERVED = 0xb0;
const G_TRI4 = 0xb1;
const G_VTXCOLORBASE = 0x07;
const EARLY_MOVEWORD_LAST_INDEX = 8;
const EARLY_MOVEWORD_INDEX_BIAS = 2;

// GBI0 is very similar to GBI1 with a few small differences,
// so we extend that instead of GBIMicrocode.
export class GBI0 extends GBI1 {
  constructor(state, ramDV) {
    super(state, ramDV);
    this.vertexStride = 10;

    this.rdpCommandBuffer = new ArrayBuffer(0, { maxByteLength: 16 * 1024 });
    this.rdpCommandDV = new DataView(this.rdpCommandBuffer);
    this.rdpGraphics = null;

    this.gbi0Commands = new Map([
      [G_GBI0_RESERVED, this.executeUnknown.bind(this)],      // Defined as executeBranchZ for GBI1.
      [G_TRI4, this.executeTri4.bind(this)],         // Defined as executeTri2 for GBI1.
      [gbi1.Commands.G_RDPHALF_CONT, this.executeRDPHalf_Cont.bind(this)], // Defined as executeModifyVertex for GBI1.
    ]);
  }

  getHandler(command) {
    const fn = this.gbi0Commands.get(command);
    if (fn) {
      return fn;
    }
    return super.getHandler(command);
  }

  executeCullDL(cmd0, cmd1, dis) {
    // This differs from GBI1 and GBI2.
    const begin = ((cmd0 & 0x00ffffff) / 40) & 0xf;
    const end = (cmd1 / 40) & 0xf;

    const result = this.testClipFlags(begin, end);

    if (dis) {
      dis.text(`gSPCullDisplayList(${begin}, ${end}); // ${result ? 'continue' : 'end'}`);
    }

    if (!result) {
      this.state.endDisplayList();
    }
  }

  executeVertex(cmd0, cmd1, dis) {
    const n = ((cmd0 >>> 20) & 0xf) + 1;
    const v0 = (cmd0 >>> 16) & 0xf;
    //const length = (cmd0 >>>  0) & 0xffff;
    const address = this.state.rdpSegmentAddress(cmd1);

    if (dis) {
      dis.text(`gsSPVertex(${toString32(address)}, ${v0}, ${n});`);
    }

    this.loadVertices(v0, n, address, dis);
  }

  executeRDPHalf_Cont(cmd0, cmd1, dis) {
    this.warnUnimplemented('RDPHalf_Cont');
    if (dis) {
      dis.text(`gsDPHalf_Cont(/* TODO */);`);
    }
  }

  pushRDPCommandU32(value) {
    const bufLen = this.rdpCommandBuffer.byteLength;
    this.rdpCommandBuffer.resize(bufLen + 4);
    this.rdpCommandDV.setUint32(bufLen, value, false);
  }

  // "RDP Command" insturctions are shared between Goldeneye and Perfect Dark.
  // These are RDP commands for drawing triangles, baked into the display list.
  // They seem to alternate in pairs of 0xb4 and 0xb2, and end in 0xb3.
  // The cmd1 parts of the commands form an RDP command stream.
  executeRDPCommandHalf1(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsSPRDPCommandHalf1(${toString32(cmd1)});`);
    }
    this.pushRDPCommandU32(cmd1);
  }

  executeRDPCommandHalf2(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsSPRDPCommandHalf2(${toString32(cmd1)});`);
    }
    this.pushRDPCommandU32(cmd1);
  }

  executeRDPCommandHalf22Final(cmd0, cmd1, dis) {
    if (dis) {
      dis.text(`gsSPRDPCommandHalf2Final(${toString32(cmd1)});`);
    }

    this.pushRDPCommandU32(cmd1);
    const rdpBuf = new rdp.RDPBuffer(this.rdpCommandDV, 0, this.rdpCommandDV.byteLength);

    if (dis) {
      const dasm = rdpdis.disassembleCommand(rdpBuf);
      if (dasm) {
        dis.tip(dasm.disassembly);
      }
    }

    if (!this.rdpGraphics || this.rdpGraphics.renderer !== this.renderer) {
      this.rdpGraphics = new RDPGraphics(this.state, this.ramDV, this.renderer);
    }

    // Raw RDP commands bypass RSP state; preserve HLE geometry/texture state
    // so subsequent GBI0 vertices and triangles are unaffected.
    const state = this.state;
    const savedGeometryMode = { ...state.geometryMode };
    const savedTexture = { ...state.texture };
    const savedNoNearClipping = state.noNearClipping;
    try {
      while (!rdpBuf.empty()) {
        const cmd = rdpBuf.getU32(0);
        const cmdType = (cmd >> 24) & 63;
        const cmdLen = rdp.CommandLengths[cmdType] * 8;
        if (rdpBuf.bytesRemaining() < cmdLen) {
          break;
        }
        const startAddr = rdpBuf.curAddr;
        if (cmdType !== rdp.Commands.Nop) {
          this.rdpGraphics.execute(cmdType, rdpBuf);
        }
        rdpBuf.curAddr = startAddr;
        rdpBuf.advance(cmdLen);
      }
    } finally {
      Object.assign(state.geometryMode, savedGeometryMode);
      Object.assign(state.texture, savedTexture);
      state.noNearClipping = savedNoNearClipping;
      this.rdpCommandBuffer.resize(0);
    }
  }

  executeTri4(cmd0, cmd1, dis) {
    const verts = this.state.projectedVertices;
    const tb = this.triangleBuffer;
    tb.reset();

    // Process triangles individually when disassembling
    let limit = dis ? 1 : 0;
    let commandsExecuted = this.state.executeBatch(limit, (cmd0, cmd1) => {
      const idx09 = ((cmd0 >>> 12) & 0xf);
      const idx06 = ((cmd0 >>> 8) & 0xf);
      const idx03 = ((cmd0 >>> 4) & 0xf);
      const idx00 = ((cmd0 >>> 0) & 0xf);
      const idx11 = ((cmd1 >>> 28) & 0xf);
      const idx10 = ((cmd1 >>> 24) & 0xf);
      const idx08 = ((cmd1 >>> 20) & 0xf);
      const idx07 = ((cmd1 >>> 16) & 0xf);
      const idx05 = ((cmd1 >>> 12) & 0xf);
      const idx04 = ((cmd1 >>> 8) & 0xf);
      const idx02 = ((cmd1 >>> 4) & 0xf);
      const idx01 = ((cmd1 >>> 0) & 0xf);

      if (dis) {
        dis.text(`gsSP1Triangle4(${idx00},${idx01},${idx02}, ${idx03},${idx04},${idx05}, ${idx06},${idx07},${idx08}, ${idx09},${idx10},${idx11});`);
      }

      if (idx00 !== idx01) {
        tb.pushTri(verts[idx00], verts[idx01], verts[idx02]);
      }
      if (idx03 !== idx04) {
        tb.pushTri(verts[idx03], verts[idx04], verts[idx05]);
      }
      if (idx06 !== idx07) {
        tb.pushTri(verts[idx06], verts[idx07], verts[idx08]);
      }
      if (idx09 !== idx10) {
        tb.pushTri(verts[idx09], verts[idx10], verts[idx11]);
      }
      return tb.hasCapacity(4);
    });
    this.state.currentOp += commandsExecuted - 1;
    this.renderer.flushTris(tb);
  }
}
// Launch-era Fast3D in Saikyou Habu Shougi predates G_MW_MATRIX.
// Its MoveWord reads bytes 2/3 of cmd0 as a table index/byte offset:
// DMEM[0x308 + index] contains bases 0x12c (lights), 0x70 (clip),
// 0x160 (segments), 0x330 (fog), and 0x1f0 (light colours).
export class GBI0Early extends GBI0 {
  executeMoveWord(cmd0, cmd1, dis) {
    const index = (cmd0 >>> 8) & 0xff;
    const offset = cmd0 & 0xff;
    if (index > EARLY_MOVEWORD_LAST_INDEX || (index & 1)) {
      this.warnUnimplemented('MoveWord Unknown');
      return;
    }
    // Reuse the ordinary handlers after translating to the later GBI layout.
    super.executeMoveWord(((gbi1.Commands.G_MOVEWORD << 24) | (offset << 8) | (index + EARLY_MOVEWORD_INDEX_BIAS)) >>> 0, cmd1, dis);
  }
}

export class GBI0GE extends GBI0 {
  constructor(state, ramDV) {
    super(state, ramDV);
    this.vertexStride = 10;

    this.geCommands = new Map([

      [gbi1.Commands.G_RDPHALF_CONT, this.executeRDPCommandHalf2.bind(this)],
      [gbi1.Commands.G_RDPHALF_2, this.executeRDPCommandHalf22Final.bind(this)],
      [gbi1.Commands.G_RDPHALF_1, this.executeRDPCommandHalf1.bind(this)],
    ]);
  }

  getHandler(command) {
    const fn = this.geCommands.get(command);
    if (fn) {
      return fn;
    }
    return super.getHandler(command);
  }
}

export class GBI0PD extends GBI0 {
  constructor(state, ramDV) {
    super(state, ramDV);
    this.vertexStride = 10;
    this.auxAddress = 0;

    this.pdCommands = new Map([
      // G_VTX differs from GBI0, but is handled by overriding loadVertices.
      [G_VTXCOLORBASE, this.executeSetVertexColorIndex.bind(this)],

      [gbi1.Commands.G_RDPHALF_CONT, this.executeRDPCommandHalf2.bind(this)],
      [gbi1.Commands.G_RDPHALF_2, this.executeRDPCommandHalf22Final.bind(this)],
      [gbi1.Commands.G_RDPHALF_1, this.executeRDPCommandHalf1.bind(this)],
    ]);
  }

  getHandler(command) {
    const fn = this.pdCommands.get(command);
    if (fn) {
      return fn;
    }
    return super.getHandler(command);
  }

  executeSetVertexColorIndex(cmd0, cmd1, dis) {
    const address = this.state.rdpSegmentAddress(cmd1);
    if (dis) {
      dis.text(`gsSPSetVertexColorIndex(${toString32(address)});`);
    }
    this.auxAddress = address;
  }

  // Perfect Dark loads in a different format - this is called from executeVertex.
  loadVertices(v0, n, address, dis) {
    const light = this.state.geometryMode.lighting;
    const texgen = this.state.geometryMode.textureGen;
    const texgenlin = this.state.geometryMode.textureGenLinear;
    const dv = new DataView(this.ramDV.buffer, address);

    // Additional address for normal and color data.
    const auxDV = new DataView(this.ramDV.buffer, this.auxAddress);

    if (dis) {
      this.previewVertex(v0, n, dv, dis, light);
    }

    if (v0 + n > this.state.projectedVertices.length) {
      this.warn('Too many verts');
      return;
    }

    const vtxStride = 12;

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

    for (let i = 0; i < n; ++i) {
      const vtxBase = i * vtxStride;
      const vertex = this.state.projectedVertices[v0 + i];

      vertex.set = true;

      xyz.x = dv.getInt16(vtxBase + 0);
      xyz.y = dv.getInt16(vtxBase + 2);
      xyz.z = dv.getInt16(vtxBase + 4);
      // const pad = dv.getUint8(vtxBase + 6);
      const cIdx = dv.getUint8(vtxBase + 7);
      vertex.u = dv.getInt16(vtxBase + 8) * scaleS;
      vertex.v = dv.getInt16(vtxBase + 10) * scaleT;
      // Load as little-endian (ABGR) for convenience.
      vertex.color = auxDV.getUint32(cIdx + 0, true);

      if (light) {
        const alpha = vertex.color >>> 24;
        this.unpackNormal(normal, vertex.color);
        mvmtx.transformNormal(normal, transformedNormal);
        transformedNormal.normaliseInPlace();

        vertex.color = this.calculateLighting(transformedNormal, alpha);
        if (texgenlin) {
          vertex.calculateLinearUV(transformedNormal);
        } else if (texgen) {
          vertex.calculateSphericalUV(transformedNormal);
        }
      }

      // Cache fog in shade alpha after lighting, using the clip-space position.
      this.projectInPlace(vertex, xyz, wvp, vpTransform, viTransform, fog);
    }
  }
}

export class GBI0WR extends GBI0 {
  constructor(state, ramDV) {
    super(state, ramDV);
    this.vertexStride = 5;
  }

  executeVertex(cmd0, cmd1, dis) {
    const n = ((cmd0 >>> 9) & 0x7f);
    const v0 = Math.floor(((cmd0 >>> 16) & 0xff) / 5);
    const address = this.state.rdpSegmentAddress(cmd1);

    if (dis) {
      dis.text(`gsSPVertex(${toString32(address)}, ${v0}, ${n});`);
    }

    this.loadVertices(v0, n, address, dis);
  }
}

export class GBI0SE extends GBI0 {
  constructor(state, ramDV) {
    super(state, ramDV);
    this.vertexStride = 5;
  }

  executeVertex(cmd0, cmd1, dis) {
    const n = Math.floor(((cmd0 >>> 4) & 0xfff) / 33) + 1;
    const v0 = 0;
    const address = this.state.rdpSegmentAddress(cmd1);

    if (dis) {
      dis.text(`gsSPVertex(${toString32(address)}, ${v0}, ${n});`);
    }

    this.loadVertices(v0, n, address, dis);
  }
}
