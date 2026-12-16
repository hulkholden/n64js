import { describe, expect, test } from 'bun:test';
import { RDPGraphics } from './rdp_graphics.js';
import { NullRenderer } from './null_renderer.js';
import { RSPState } from './rsp_state.js';
import { RDPBuffer } from '../../lle/rdp.js';
import { trianglePacket } from '../../../test/webgl/rdp_packet_fixtures.js';
import { createHeadlessEmulator } from '../../headless/headless_env.js';
import * as gbi from './gbi.js';

function setup() {
  const ram = new DataView(new ArrayBuffer(0x4000));
  const state = new RSPState();
  state.reset(ram, 0);
  const renderer = new NullRenderer(state);
  const processor = new RDPGraphics(state, ram, renderer);
  const command = words => {
    const dv = new DataView(new ArrayBuffer(words.length * 4));
    words.forEach((v, i) => dv.setUint32(i * 4, v));
    processor.execute((words[0] >>> 24) & 63, new RDPBuffer(dv, 0, dv.byteLength));
  };
  return { ram, state, renderer, processor, command };
}

describe('raw RDP graphics', () => {
  test('observes draw modes after raw RDP state commands, not when merely configured', () => {
    const { renderer, command } = setup();
    const modes = [];
    renderer.onGraphicsMode = info => modes.push(info);
    command([0xef100000, 0xc8112078]);
    command([0xfc123456, 0xffabcdef]);
    expect(modes).toEqual([]);
    command(trianglePacket());
    expect(modes).toEqual([{ otherModeH: 0x100000, otherModeL: 0xc8112078, combineHi: 0x123456, combineLo: 0xffabcdef }]);
  });

  test('uses physical image addresses regardless of the last HLE segment table', () => {
    const { state, command, renderer } = setup();
    state.segments[1] = 0x2000;
    state.segments[0] = 0x1000;
    const targets = [];
    renderer.setColorImage = image => targets.push(image);
    command([0xff10013f, 0x01000040]);
    command([0xfd100003, 0x100]);
    command([0xfe000000, 0x01000080]);
    expect(state.colorImage).toEqual({ format: 0, size: 2, width: 320, address: 0x01000040 });
    expect(state.textureImage.address).toBe(0x100);
    expect(state.depthImage.address).toBe(0x01000080);
    expect(targets).toEqual([state.colorImage]);
  });

  test('masks SetColorImage and SetTextureImage width to 10 bits', () => {
    const { state, processor, command } = setup();
    // Set reserved bits 11..10 alongside width - 1 = 319 (0x13f) and 3 (0x003).
    command([0xff100d3f, 0x00010000]);
    command([0xfd100c03, 0x00020000]);
    expect(state.colorImage.width).toBe(320);
    expect(state.textureImage.width).toBe(4);

    processor.executeSetTImg(0xfd100c0f, 0x00020000);
    expect(state.textureImage.width).toBe(16);
  });

  test('preserves both SetScissor interlace mode bits', () => {
    const { state, command } = setup();
    for (const mode of [
      gbi.ScissorMode.G_SC_NON_INTERLACE,
      gbi.ScissorMode.G_SC_EVEN_INTERLACE,
      gbi.ScissorMode.G_SC_ODD_INTERLACE,
    ]) {
      command([0xed000000, (mode << 24) | ((320 * 4) << 12) | (240 * 4)]);
      expect(state.scissor.mode).toBe(mode);
    }
  });

  test.each([0x24, 0x25])('decodes a four-word rectangle without reading GBI wrappers (%s)', opcode => {
    const { state, renderer, command } = setup();
    state.pc = 0x1234;
    state.rdpOtherModeH = gbi.CycleType.G_CYC_1CYCLE;
    const draws = [];
    renderer.texRect = (...args) => draws.push(args);
    command([(opcode << 24) | (32 << 12) | 16, (2 << 24), (32 << 16) | 64, (1024 << 16) | 2048]);
    expect(state.pc).toBe(0x1234);
    expect(draws).toEqual([[2, 0, 0, 8, 4, 1, 2, opcode === 0x24 ? 9 : 5, opcode === 0x24 ? 10 : 18, opcode === 0x25]]);
  });

  test('dispatches FillRectangle with combiner null color and fractional bounds in 1CYCLE/2CYCLE', () => {
    const { state, renderer, command } = setup();
    state.colorImage = { format: 0, size: 3, width: 320, address: 0x1000 };
    state.depthImage.address = 0x2000;
    state.fillColor = 0xff8040ff;
    const fills = [];
    renderer.fillRect = (...args) => fills.push(args);

    for (const cycle of [gbi.CycleType.G_CYC_1CYCLE, gbi.CycleType.G_CYC_2CYCLE]) {
      state.rdpOtherModeH = cycle;
      command([0xf6000000 | (42 << 12) | 22, (6 << 12) | 10]);
    }
    state.rdpOtherModeH = gbi.CycleType.G_CYC_COPY;
    command([0xf6000000 | (42 << 12) | 22, (6 << 12) | 10]);

    expect(fills).toEqual([
      [1.5, 2.5, 10.5, 5.5, null],
      [1.5, 2.5, 10.5, 5.5, null],
      [1, 2, 11, 6, { r: 1, g: 128 / 255, b: 64 / 255, a: 1 }],
    ]);
  });

  test.each([false, true])('restores screen positions, shade, tile, depth and texture perspective=%s', perspective => {
    const { state, renderer, command } = setup();
    state.rdpOtherModeH = perspective ? gbi.G_TP_MASK : 0;
    let draw;
    renderer.flushTris = (tb, options) => {
      draw = { count: tb.numTris, positions: [...tb.positions.slice(0, tb.numTris * 12)],
        colors: [...tb.colours.slice(0, tb.numTris * 3)], coords: [...tb.coords.slice(0, tb.numTris * 6)], options };
    };
    command(trianglePacket({ tile: 3, zbuffer: true }));
    expect(state.texture.tile).toBe(3);
    expect(state.geometryMode.zbuffer).toBe(1);
    expect(draw.count).toBe(2);
    expect(draw.options).toBeUndefined();
    expect(draw.colors[0]).toBe(0xff000000);
    expect(draw.colors[1]).toBe(0xff000080);
    expect(draw.positions[3]).toBe(perspective ? 2 : 1);
    expect(draw.positions[7]).toBe(perspective ? 4 : 1);
    expect(draw.positions[4] / draw.positions[7]).toBeCloseTo(8 / 160 - 1);
    expect(draw.positions[5] / draw.positions[7]).toBe(1);
    expect(draw.positions[2]).toBe(0); // Z = 1/2 in device depth.
    expect(draw.coords[2]).toBe(perspective ? 8 : 4);
  });

  test.each([0.25, 0.75])('keeps attributes fixed to a sloping major edge at fractional X %s', fraction => {
    const { state, renderer, command } = setup();
    state.rdpOtherModeH = gbi.G_TP_MASK;
    const packet = trianglePacket({ zbuffer: true });
    // XH is specified at floor(YH). Both upper edges start at the same
    // point at YH = 0.5. The major edge moves 1/4 pixel per scanline.
    const xh = (2 + fraction) * 65536;
    packet[0] = (packet[0] & ~0x3fff) | 42; // YL = 10.5
    packet[1] = (10 << 16) | 2; // YM = 2.5
    packet[2] = xh + 5.625 * 65536;
    packet[3] = -0.375 * 65536;
    packet[4] = xh;
    packet[5] = 0.25 * 65536;
    packet[6] = xh - 1.25 * 65536;
    packet[7] = 2.75 * 65536;
    packet[41] = 0x04000000; // dZ/dX
    let draw;
    renderer.flushTris = tb => { draw = tb; };
    command(packet);
    expect(draw.numTris).toBe(4);
    // d/de is zero for all attributes. The edge vertices must agree
    // at the top, at both sides of the split and at the bottom.
    for (const i of [0, 1, 2, 3, 4, 6, 8, 9, 11]) {
      expect(draw.coords[i * 2]).toBeCloseTo(0);
      expect(draw.positions[i * 4 + 3]).toBeCloseTo(2);
      expect(draw.positions[i * 4 + 2]).toBeCloseTo(0);
      expect(draw.colours[i]).toBe(0xff000000);
    }
    // The minor edge is five pixels away at the split.
    expect(draw.coords[5 * 2]).toBeCloseTo(5 * 8 * 1024 / (16384 - 5 * 1024));
    expect(draw.colours[5]).toBe(0xff000050);
  });

  test('defaults non-Z raw RDP triangles to NDC -1 (hardware Z = 0)', () => {
    const { state, renderer, command } = setup();
    state.rdpOtherModeH = gbi.G_TP_MASK;
    let draw;
    renderer.flushTris = tb => {
      draw = { positions: [...tb.positions.slice(0, tb.numTris * 12)] };
    };
    command(trianglePacket({ zbuffer: false }));
    for (let i = 0; i < draw.positions.length; i += 4) {
      expect(draw.positions[i + 2] / draw.positions[i + 3]).toBeCloseTo(-1);
    }
  });

  test('clamps out-of-range YM split bounds to [YH, YL]', () => {
    const { renderer, command } = setup();
    const screenY = tb => {
      const viHeight = renderer.nativeTransform.viHeight;
      const ys = [];
      for (let i = 0; i < tb.numTris * 12; i += 4) {
        ys.push((1 - tb.positions[i + 1] / tb.positions[i + 3]) * viHeight / 2);
      }
      return ys;
    };

    let ys = [];
    renderer.flushTris = tb => { ys = screenY(tb); };

    // YM > YL: upper trapezoid must stop at YL = 8, not extend to YM = 20.
    const pastBottom = trianglePacket();
    pastBottom[0] = (pastBottom[0] & ~0x3fff) | (8 * 4); // YL = 8
    pastBottom[1] = ((20 * 4) << 16) | (2 * 4); // YM = 20, YH = 2
    pastBottom[6] = 8 << 16; // XM
    command(pastBottom);
    expect(Math.min(...ys)).toBeCloseTo(2);
    expect(Math.max(...ys)).toBeCloseTo(8);

    // YM < YH: lower trapezoid must start at YH = 4, not extend up to YM = 1.
    const aboveTop = trianglePacket();
    aboveTop[0] = (aboveTop[0] & ~0x3fff) | (10 * 4); // YL = 10
    aboveTop[1] = ((1 * 4) << 16) | (4 * 4); // YM = 1, YH = 4
    command(aboveTop);
    expect(Math.min(...ys)).toBeCloseTo(4);
    expect(Math.max(...ys)).toBeCloseTo(10);

    // YL < YH: inverted vertical span must emit zero triangles.
    let count = -1;
    renderer.flushTris = tb => { count = tb.numTris; };
    const inverted = trianglePacket();
    inverted[0] = (inverted[0] & ~0x3fff) | (2 * 4); // YL = 2
    inverted[1] = ((4 * 4) << 16) | (8 * 4); // YM = 4, YH = 8
    command(inverted);
    expect(count).toBe(0);
  });

  test('defaults non-shaded raw RDP triangles to zero RGBA', () => {
    const { renderer, command } = setup();
    let colours = [];
    renderer.flushTris = tb => {
      colours = [...tb.colours.slice(0, tb.numTris * 3)];
    };
    command(trianglePacket({ shade: false, texture: false }));
    expect(colours.length).toBeGreaterThan(0);
    expect(colours.every(c => c === 0)).toBe(true);
  });

  test('clears leaked noNearClipping from prior HLE state when drawing raw RDP triangles', () => {
    const { state, renderer, command } = setup();
    state.noNearClipping = true;
    let observedNoNearClipping;
    renderer.flushTris = () => {
      observedNoNearClipping = state.noNearClipping;
    };
    command(trianglePacket());
    expect(observedNoNearClipping).toBe(false);
  });

  test('loads texture bytes into persistent TMEM and observes the selected tile at draw time', async () => {
    const { state, ram, renderer, command } = setup();
    const { hardware } = await createHeadlessEmulator({
      romBuffer: new ArrayBuffer(0x1000), rominfo: { cic: '6102', tvType: 1, save: 'Eeprom4k' },
    });
    const seen = [];
    renderer.onTextureUse = info => seen.push(info);
    ram.setUint32(0x100, 0xf80107c1);
    hardware.ram.u8.set(new Uint8Array(ram.buffer));
    command([0xfd100001, 0x100]); // RGBA16, width 2
    command([0xf5100200, 0]); // RGBA16 tile, line = 1
    command([0xf4000000, 4 << 12]); // LoadTile, two pixels
    expect([...state.tmem.tmemData.slice(0, 4)]).toEqual([0xf8, 1, 7, 0xc1]);
    state.rdpOtherModeH = 0;
    command(trianglePacket());
    expect(seen).toEqual([{ format: 0, size: 2 }]);
    expect(() => command([0x01000000, 0])).toThrow('Unsupported RDP command');
  });
});
