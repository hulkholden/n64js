import { describe, expect, test } from 'bun:test';
import * as gbi from '../gbi.js';
import { GBI0GE, GBI0PD } from './gbi0.js';
import { NullRenderer } from '../null_renderer.js';
import { RSPState } from '../rsp_state.js';

// Captured GoldenEye 007 sky ShadeTextureTriangle packet (yh = 10, ym = 10, yl = 229.75).
const GOLDENEYE_SKY_TRI2 = [
  0xce800397, 0x00280028, 0x013fc000, 0x00000000, 0x00000000, 0x0001747e, 0x00000000, 0x07550000,
  0x00ff00ff, 0x00ff00ff, 0x00000000, 0x00000000, 0x80008000, 0x80008000, 0x00000000, 0x00000000,
  0xffffffff, 0xffff0000, 0xffffffff, 0xffff0000, 0xefb1f206, 0xf5840000, 0xefb1f206, 0xf5840000,
  0x03ef0499, 0x3f7d0000, 0x0000fffe, 0x00000000, 0x8c14f430, 0x2b400000, 0x082ae7ea, 0x68580000,
  0xfffcfffc, 0xffdd0000, 0xfffcfffd, 0xffdc0000, 0xe2483af8, 0x420a0000, 0xd666d284, 0xaa360000,
];

function sendRawRDPWords(microcode, words, dis = null) {
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (i === words.length - 1) {
      microcode.executeRDPCommandHalf22Final(0xb3000000, word, dis);
    } else if ((i & 1) === 0) {
      microcode.executeRDPCommandHalf1(0xb4000000, word, dis);
    } else {
      microcode.executeRDPCommandHalf2(0xb2000000, word, dis);
    }
  }
}

describe('GBI0GE/GBI0PD inline raw RDP triangles', () => {
  test.each([GBI0GE, GBI0PD])('renders perspective-correct raw RDP triangles and restores HLE state (%p)', Microcode => {
    const ram = new DataView(new ArrayBuffer(0x1000));
    const state = new RSPState();
    state.reset(ram, 0);
    const renderer = new NullRenderer(state);
    renderer.nativeTransform.initDimensions(320, 240);
    const microcode = new Microcode(state, ram);
    microcode.renderer = renderer;

    state.rdpOtherModeH = gbi.G_TP_MASK;
    state.noNearClipping = true;
    state.setTexture(0.5, 0.25, 2, 5);
    Object.assign(state.geometryMode, {
      zbuffer: 1, texture: 0, shade: 0, shadeSmooth: 0,
      cullFront: 0, cullBack: 1, lighting: 1, textureGen: 1, fog: 1,
    });
    const expectedGeom = { ...state.geometryMode };
    const expectedTex = { ...state.texture };

    let draw = null;
    renderer.flushTris = tb => {
      draw = {
        numTris: tb.numTris,
        positions: [...tb.positions.slice(0, tb.numTris * 12)],
        colours: [...tb.colours.slice(0, tb.numTris * 3)],
        coords: [...tb.coords.slice(0, tb.numTris * 6)],
      };
    };

    const disText = [];
    const disTips = [];
    const dis = { text: t => disText.push(t), tip: t => disTips.push(t) };

    sendRawRDPWords(microcode, GOLDENEYE_SKY_TRI2, dis);

    // Flat-top triangle (yh === ym = 10, yl = 229.75) emits the lower trapezoid.
    expect(draw).not.toBeNull();
    expect(draw.numTris).toBe(2);

    const screenY = [];
    const ws = [];
    for (let i = 0; i < draw.positions.length; i += 4) {
      const w = draw.positions[i + 3];
      ws.push(w);
      screenY.push((1 - draw.positions[i + 1] / w) * 240 / 2);
    }
    expect(Math.min(...screenY)).toBeCloseTo(10);
    expect(Math.max(...screenY)).toBeCloseTo(229.75);
    // Perspective W increases from top (~2.016) toward horizon (~3.86).
    expect(Math.min(...ws)).toBeGreaterThan(1.9);
    expect(Math.max(...ws)).toBeGreaterThan(3.5);
    // Shade RGBA interpolates along the edge rather than defaulting to white.
    expect(draw.colours.some(c => c !== 0xffffffff)).toBe(true);

    // Surrounding HLE RSP state is preserved untouched.
    expect(state.geometryMode).toEqual(expectedGeom);
    expect(state.texture).toEqual(expectedTex);
    expect(state.noNearClipping).toBe(true);
    expect(disText.length).toBe(GOLDENEYE_SKY_TRI2.length);
    expect(disTips.some(t => t.includes('ShadeTextureTriangle'))).toBe(true);
  });
});
