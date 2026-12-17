import { afterEach, describe, expect, test } from 'bun:test';
import { performanceProfile, setPerformanceProfiling } from '../debug/performance_profile.js';
import { PI_STATUS_DMA_BUSY, PI_STATUS_REG } from '../devices/pi.js';
import * as regs from './cpu0reg.js';
import * as decode from './decode.js';
import {
  analyzeIdempotentSelfLoop,
  classifyCounterDelaySlot,
  isIdlePollSafeAddress,
  isUnconditionalSelfBranch,
} from './idle_loop.js';
import {
  DEFAULT_PC,
  JR_RA,
  cacheOp,
  compileFragmentAt,
  copMove,
  createTestEmulator,
  iop,
  jump,
  special,
} from './test_helpers.js';

const jal = addr => ((decode.OP_JAL << 26) | ((addr >>> 2) & 0x03ffffff)) >>> 0;

afterEach(() => {
  setPerformanceProfiling(false);
});

async function createLoopFixture(words, entry = DEFAULT_PC) {
  const e = await createTestEmulator();
  const { cpu0: cpu, hardware: h } = e;
  cpu.reset();
  cpu.setRandomSource(() => 0.5);
  cpu.setControlU32(regs.controlStatus, 0x20000000);
  cpu.cop1ControlChanged();
  words.forEach((word, i) => h.ram.set32((entry & 0x7fffff) + i * 4, word));
  return { e, cpu, h, entry };
}

function captureState(cpu, h) {
  const events = [];
  let deadline = cpu.eventQueue.cyclesToFirstEvent;
  for (let event = cpu.eventQueue.firstEvent; event; event = event.next) {
    events.push([event.type, deadline]);
    deadline += event.cyclesToNextEvent;
  }
  return {
    pc: cpu.pc,
    delayPC: cpu.delayPC,
    count: cpu.controlCountValue,
    gpr: [...cpu.gprU32],
    cop0: [...cpu.controlRegU32],
    ram: [...h.ram.u8.slice(0x3000, 0x3040)],
    events,
  };
}

function stepsFromWords(words, basePC = DEFAULT_PC) {
  return words.map((instruction, i) => ({
    pc: (basePC + i * 4) >>> 0,
    instruction: instruction >>> 0,
  }));
}

describe('idle_loop static analysis and safety predicates', () => {
  test('isIdlePollSafeAddress allows RDRAM, TLB VA, and read-pure MMIO status registers only', () => {
    // RDRAM KSEG0, KSEG1, and TLB-mapped virtual space.
    expect(isIdlePollSafeAddress(0x80000000)).toBe(true);
    expect(isIdlePollSafeAddress(0x807ffffc)).toBe(true);
    expect(isIdlePollSafeAddress(0xa0000000)).toBe(true);
    expect(isIdlePollSafeAddress(0xa07ffffc)).toBe(true);
    expect(isIdlePollSafeAddress(0x00116704)).toBe(true);
    expect(isIdlePollSafeAddress(0x40065c12)).toBe(true);

    // Event-driven read-pure MMIO status registers.
    for (const addr of [
      0xa4040010, // SP_STATUS_REG
      0xa4040014, // SP_DMA_FULL_REG
      0xa4040018, // SP_DMA_BUSY_REG
      0xa410000c, // DPC_STATUS_REG
      0xa4300008, // MI_INTR_REG
      0xa450000c, // AI_STATUS_REG
      0xa4600010, // PI_STATUS_REG
      0xa4800018, // SI_STATUS_REG
    ]) {
      expect(isIdlePollSafeAddress(addr)).toBe(true);
    }

    // Cycle-varying, side-effecting, or non-RDRAM regions must be rejected.
    for (const addr of [
      0xa4400010, // VI_V_CURRENT_LINE_REG
      0xa4500004, // AI_LEN_REG
      0xa404001c, // SP_SEMAPHORE_REG (read side-effect!)
      0xa4100010, // DPC_CLOCK_REG
      0xa0800000, // Past 8 MiB RDRAM
      0xb0000000, // Cartridge ROM
      0xbfc00000, // PIF
    ]) {
      expect(isIdlePollSafeAddress(addr)).toBe(false);
    }
  });

  test('classifyCounterDelaySlot recognizes NOP and ADDIU/DADDIU self-increments only', () => {
    expect(classifyCounterDelaySlot(0)).toEqual({ kind: 'nop' });
    expect(classifyCounterDelaySlot(iop(decode.OP_ADDIU, 0, 0, 1))).toEqual({ kind: 'nop' });
    expect(classifyCounterDelaySlot(iop(decode.OP_ADDIU, 8, 8, 1))).toEqual({ kind: 'addiu', reg: 8, delta: 1 });
    expect(classifyCounterDelaySlot(iop(decode.OP_DADDIU, 4, 4, -1))).toEqual({ kind: 'daddiu', reg: 4, delta: -1 });

    // Non-self-increment, trapping ADDI/DADDI, or other ops must return null.
    expect(classifyCounterDelaySlot(iop(decode.OP_ADDIU, 8, 9, 1))).toBeNull();
    expect(classifyCounterDelaySlot(iop(decode.OP_ADDI, 8, 8, 1))).toBeNull();
    expect(classifyCounterDelaySlot(iop(decode.OP_DADDI, 8, 8, 1))).toBeNull();
    expect(classifyCounterDelaySlot(special(decode.SPECIAL_ADDU, 8, 9, 8))).toBeNull();
  });

  test('isUnconditionalSelfBranch matches only unconditional self-targeting jumps/branches', () => {
    expect(isUnconditionalSelfBranch(DEFAULT_PC, jump(DEFAULT_PC))).toBe(true);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, jump(DEFAULT_PC + 8))).toBe(false);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_BEQ, 0, 0, -1))).toBe(true);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_BEQ, 8, 8, -1))).toBe(true);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_BEQ, 8, 9, -1))).toBe(false);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_BEQL, 0, 0, -1))).toBe(true);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_BLEZ, 0, 0, -1))).toBe(true);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_BLEZ, 8, 0, -1))).toBe(false);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_REGIMM, 0, decode.REGIMM_BGEZ, -1))).toBe(true);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_REGIMM, 8, decode.REGIMM_BGEZ, -1))).toBe(false);
    expect(isUnconditionalSelfBranch(DEFAULT_PC, iop(decode.OP_BNE, 8, 9, -1))).toBe(false);
  });

  test('analyzeIdempotentSelfLoop accepts pure polling loops and rejects impure or stateful loops', () => {
    // Pure static RDRAM poll: LUI v0, 0x800c; LHU v0, 0x4c26(v0); BEQ v0, s1, -3; NOP
    const staticPoll = analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LUI, 0, 2, 0x800c),
      iop(decode.OP_LHU, 2, 2, 0x4c26),
      iop(decode.OP_BEQ, 2, 17, -3),
      0,
    ]));
    expect(staticPoll).toEqual({
      kind: 'idempotent',
      skipAfterIterations: 1,
      skipAfterOps: 4,
      dynamicLoadChecks: [],
      inlineLoadChecks: [],
    });

    // Rotated SM64-style poll: SLT at, t7, a0; BNEL at, r0, -2; LW t7, 0(v0)
    const rotatedPoll = analyzeIdempotentSelfLoop(stepsFromWords([
      special(decode.SPECIAL_SLT, 15, 4, 1),
      iop(decode.OP_BNEL, 1, 0, -2),
      iop(decode.OP_LW, 2, 15, 0),
    ]));
    expect(rotatedPoll).toEqual({
      kind: 'idempotent',
      skipAfterIterations: 3,
      skipAfterOps: 9,
      dynamicLoadChecks: [{ baseReg: 2, offset: 0 }],
      inlineLoadChecks: [],
    });

    // Static unsafe MMIO poll (VI_V_CURRENT_LINE_REG): rejected at compile time.
    const viPoll = analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LUI, 0, 2, 0xa440),
      iop(decode.OP_LW, 2, 2, 0x0010),
      iop(decode.OP_BEQ, 2, 0, -3),
      0,
    ]));
    expect(viPoll).toBeNull();

    // Rejects stores, MFC0 Count, CACHE, LWL, counter cycles, and pointer chasing.
    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_SW, 16, 8, 0),
      iop(decode.OP_BEQ, 0, 0, -2),
      0,
    ]))).toBeNull();

    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      copMove(decode.OP_COP0, decode.COP_MF, 8, regs.controlCount),
      iop(decode.OP_SLTU, 8, 9, 1),
      iop(decode.OP_BNE, 1, 0, -3),
      0,
    ]))).toBeNull();

    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      cacheOp(0x01, 8, 0),
      iop(decode.OP_BEQ, 0, 0, -2),
      0,
    ]))).toBeNull();

    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LWL, 16, 8, 0),
      iop(decode.OP_BEQ, 8, 0, -2),
      0,
    ]))).toBeNull();

    // Counter induction cycle: ADDIU t0, t0, 1; BNE t0, t1, -2; NOP
    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_ADDIU, 8, 8, 1),
      iop(decode.OP_BNE, 8, 9, -2),
      0,
    ]))).toBeNull();

    // Pointer chasing: LW s0, 0(s0); BNE s0, r0, -2; NOP
    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LW, 16, 16, 0),
      iop(decode.OP_BNE, 16, 0, -2),
      0,
    ]))).toBeNull();

    // Base register written both before (dynamically) and overwritten by the load itself:
    // validated inline immediately before the load step.
    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      special(decode.SPECIAL_ADDU, 16, 17, 2),
      iop(decode.OP_LW, 2, 2, 0),
      iop(decode.OP_BEQ, 2, 0, -3),
      0,
    ]))).toEqual({
      kind: 'idempotent',
      skipAfterIterations: 1,
      skipAfterOps: 4,
      dynamicLoadChecks: [],
      inlineLoadChecks: [{ stepIdx: 1, baseReg: 2, offset: 0 }],
    });
  });
});

describe('Tier 1 idempotent self-loop skipping (bit-exact interpreter vs dynarec)', () => {
  test('pure RDRAM polling loop skips whole iterations and matches interpreter across deadlines', async () => {
    // Fighting Force / MK4 style 3-op loop:
    //   LW  v0, 0(s0)
    //   BEQ v0, r0, loop
    //   NOP
    //   ADDIU t0, r0, 77
    //   JR ra; NOP
    const words = [
      iop(decode.OP_LW, 16, 2, 0),
      iop(decode.OP_BEQ, 2, 0, -2),
      0,
      iop(decode.OP_ADDIU, 0, 8, 77),
      JR_RA,
      0,
    ];

    for (const deadline of [99, 100, 101, 102]) {
      const states = [];
      for (const compiled of [false, true]) {
        const { e, cpu, h, entry } = await createLoopFixture(words);
        const init = () => {
          cpu.pc = entry;
          cpu.delayPC = null;
          cpu.controlCountValue = 0;
          cpu.gprU32.fill(0);
          cpu.setRegS32Extend(16, 0x80003000);
          cpu.setRegS32Extend(31, entry + 12);
          h.ram.set32(0x3000, 0);
        };
        init();
        if (compiled) {
          const frag = compileFragmentAt(cpu, entry, 3);
          expect(frag.getCode()).toContain('skipIdempotentLoop');
        }
        init();
        cpu.addEvent('FlagReady', deadline, () => {
          h.ram.set32(0x3000, 1);
        });
        setPerformanceProfiling(true);
        cpu.run(deadline + 12);
        expect(e.fatalError()).toBeNull();
        expect(cpu.getRegS32Lo(8)).toBe(77);
        if (compiled) {
          expect(performanceProfile.counters.speedHackActivations).toBeGreaterThan(0);
          expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThanOrEqual(80);
          expect(performanceProfile.counters.compiledOps).toBeLessThan(20);
        }
        states.push(captureState(cpu, h));
        setPerformanceProfiling(false);
      }
      expect(states[1]).toEqual(states[0]);
    }
  });

  test('rotated branch-likely polling loops (SM64 and Pokemon Stadium 2) handle both wait and early-exit on reloaded value', async () => {
    // SM64-style: SLT at, t7, a0; BNEL at, r0, loop; LW t7, 0(v0)
    // Pokemon Stadium 2-style: BEQL s0, t2, loop; LW t2, 0(s1)
    const cases = [
      {
        name: 'SM64 SLT+BNEL+LW',
        words: [
          special(decode.SPECIAL_SLT, 15, 4, 1),
          iop(decode.OP_BNEL, 1, 0, -2),
          iop(decode.OP_LW, 2, 15, 0),
          iop(decode.OP_ADDIU, 0, 8, 99),
          JR_RA,
          0,
        ],
        len: 3,
        setup: (cpu, h, ramVal) => {
          cpu.setRegS32Extend(2, 0x80003000); // v0
          cpu.setRegS32Extend(4, 10);         // a0
          cpu.setRegS32Extend(15, 0);         // t7 initially < 10
          h.ram.set32(0x3000, ramVal);
        },
        waitVal: 5,
        readyVal: 10,
      },
      {
        name: 'Pokemon Stadium 2 BEQL+LW',
        words: [
          iop(decode.OP_BEQL, 16, 10, -1),
          iop(decode.OP_LW, 17, 10, 0),
          iop(decode.OP_ADDIU, 0, 8, 99),
          JR_RA,
          0,
        ],
        len: 2,
        setup: (cpu, h, ramVal) => {
          cpu.setRegS32Extend(16, 42);        // s0
          cpu.setRegS32Extend(10, 42);        // t2 initially == 42
          cpu.setRegS32Extend(17, 0x80003000);// s1
          h.ram.set32(0x3000, ramVal);
        },
        waitVal: 42,
        readyVal: 43,
      },
    ];

    for (const c of cases) {
      // Test both: (a) RAM stays in wait state until event, and (b) RAM is already
      // ready on entry so iteration 1 takes back-edge on stale reg, reloads, and
      // iteration 2 MUST exit without skipping!
      for (const scenario of ['wait-until-event', 'exit-after-first-reload']) {
        const states = [];
        for (const compiled of [false, true]) {
          const { e, cpu, h, entry } = await createLoopFixture(c.words);
          cpu.pc = entry;
          cpu.delayPC = null;
          c.setup(cpu, h, c.waitVal);
          if (compiled) {
            const frag = compileFragmentAt(cpu, entry, c.len);
            expect(frag.getCode()).toContain('skipIdempotentLoop');
          }

          cpu.pc = entry;
          cpu.delayPC = null;
          cpu.controlCountValue = 0;
          cpu.gprU32.fill(0);
          c.setup(cpu, h, scenario === 'wait-until-event' ? c.waitVal : c.readyVal);
          cpu.setRegS32Extend(31, entry + c.len * 4);
          cpu.addEvent('FlagReady', 120, () => {
            h.ram.set32(0x3000, c.readyVal);
          });
          setPerformanceProfiling(true);
          cpu.run(135);
          expect(e.fatalError()).toBeNull();
          expect(cpu.getRegS32Lo(8)).toBe(99);
          if (compiled) {
            if (scenario === 'wait-until-event') {
              expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(90);
            } else {
              expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
            }
          }
          states.push(captureState(cpu, h));
          setPerformanceProfiling(false);
        }
        expect(states[1]).toEqual(states[0]);
      }
    }
  });

  test('indirect double-load polling loop (Mission Impossible) skips cleanly and matches interpreter', async () => {
    // LUI v0, 0x8000; LBU v0, 0x3000(v0); ANDI v0, v0, 0xff;
    // LUI at, 0x8000; ADDU at, at, v0; LBU v0, 0x3010(at); BNE v0, r0, loop; NOP
    const words = [
      iop(decode.OP_LUI, 0, 2, 0x8000),
      iop(decode.OP_LBU, 2, 2, 0x3000),
      iop(decode.OP_ANDI, 2, 2, 0x00ff),
      iop(decode.OP_LUI, 0, 1, 0x8000),
      special(decode.SPECIAL_ADDU, 1, 2, 1),
      iop(decode.OP_LBU, 1, 2, 0x3010),
      iop(decode.OP_BNE, 2, 0, -7),
      0,
      iop(decode.OP_ADDIU, 0, 8, 55),
      JR_RA,
      0,
    ];
    const states = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        cpu.setRegS32Extend(31, entry + 32);
        h.ram.u8[0x3000] = 3;
        h.ram.u8[0x3013] = 1;
      };
      init();
      if (compiled) {
        const frag = compileFragmentAt(cpu, entry, 8);
        expect(frag.getCode()).toContain('skipIdempotentLoop');
        expect(frag.getCode()).toContain('isIdlePollSafeAddress');
      }
      init();
      cpu.addEvent('ClearFlag', 200, () => {
        h.ram.u8[0x3013] = 0;
      });
      setPerformanceProfiling(true);
      cpu.run(220);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(55);
      if (compiled) {
        expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(150);
      }
      states.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(states[1]).toEqual(states[0]);
  });

  test('leaf-getter polling loop with backward JR ra return (Waialae Country Club) compiles as a single idempotent self-loop', async () => {
    // Caller at 0x80001000 calls leaf getter at higher address 0x80001020:
    //   0x80001000: JAL  0x80001020
    //   0x80001004: NOP
    //   0x80001008: ANDI v0, v0, 0xffff
    //   0x8000100c: BEQ  v0, r0, 0x80001000
    //   0x80001010: NOP
    //   0x80001014: ADDIU t0, r0, 88
    //   0x80001018: JR   ra; NOP
    // Getter at 0x80001020:
    //   0x80001020: LUI  v0, 0x8000
    //   0x80001024: JR   ra
    //   0x80001028: LHU  v0, 0x3000(v0)
    const words = [
      jal(DEFAULT_PC + 0x20),
      0,
      iop(decode.OP_ANDI, 2, 2, 0xffff),
      iop(decode.OP_BEQ, 2, 0, -4),
      0,
      iop(decode.OP_ADDIU, 0, 8, 88),
      JR_RA,
      0,
      iop(decode.OP_LUI, 0, 2, 0x8000),
      JR_RA,
      iop(decode.OP_LHU, 2, 2, 0x3000),
    ];

    const states = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        h.ram.set16(0x3000, 0);
      };
      init();
      if (compiled) {
        const frag = compileFragmentAt(cpu, entry, 8);
        expect(frag.opsCompiled).toBe(8);
        expect(frag.getCode()).toContain('do {');
        expect(frag.getCode()).toContain('skipIdempotentLoop');
      }
      init();
      cpu.addEvent('Ready', 200, () => {
        h.ram.set16(0x3000, 1);
      });
      setPerformanceProfiling(true);
      cpu.run(220);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(88);
      if (compiled) {
        expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(150);
      }
      states.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(states[1]).toEqual(states[0]);
  });

  test('NOP-padded 33-op PI_STATUS_REG polling loop (IPL3 boot loop) compiles as an idempotent self-loop and skips', async () => {
    const words = [
      ...Array(28).fill(0),
      iop(decode.OP_LUI, 0, 11, 0xa460),
      iop(decode.OP_LW, 11, 11, 0x0010),
      iop(decode.OP_ANDI, 11, 11, 0x0001),
      iop(decode.OP_BNE, 11, 0, -32),
      0,
      iop(decode.OP_ADDIU, 0, 8, 123),
      JR_RA,
      0,
    ];
    const states = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        h.pi_reg.setBits32(PI_STATUS_REG, PI_STATUS_DMA_BUSY);
      };
      init();
      if (compiled) {
        const frag = compileFragmentAt(cpu, entry, 33);
        expect(frag.opsCompiled).toBe(33);
        expect(frag.getCode()).toContain('do {');
        expect(frag.getCode()).toContain('skipIdempotentLoop');
      }
      init();
      cpu.addEvent('PIDone', 1000, () => {
        h.pi_reg.clearBits32(PI_STATUS_REG, PI_STATUS_DMA_BUSY);
      });
      setPerformanceProfiling(true);
      cpu.run(1050);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(123);
      if (compiled) {
        expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(900);
      }
      states.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(states[1]).toEqual(states[0]);
  });

  test('does not skip idempotent polling loop while RSP is active, and resumes skipping once RSP halts', async () => {
    const words = [
      iop(decode.OP_LW, 16, 2, 0),
      iop(decode.OP_BEQ, 2, 0, -2),
      0,
    ];
    const states = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        cpu.setRegS32Extend(16, 0x80003000);
        h.ram.set32(0x3000, 0);
        // RSP runs 6 scalar ADDIU r1, r1, 1 instructions then BREAK (halts RSP).
        for (let i = 0; i < 6; i++) {
          h.rsp.imem.set32(i * 4, iop(decode.OP_ADDIU, 1, 1, 1));
        }
        h.rsp.imem.set32(24, 0x0000000d); // BREAK
        h.rsp.pc = 0;
        h.rsp.setRegS32(1, 0);
        h.rsp.halted = false;
      };
      init();
      if (compiled) {
        const frag = compileFragmentAt(cpu, entry, 3);
        expect(frag.getCode()).toContain('skipIdempotentLoop');
      }
      init();
      setPerformanceProfiling(true);
      cpu.run(120);
      expect(e.fatalError()).toBeNull();
      expect(h.rsp.halted).toBe(true);
      expect(h.rsp.getRegS32(1)).toBe(6);
      if (compiled) {
        expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(80);
      }
      states.push({ ...captureState(cpu, h), rspR1: h.rsp.getRegS32(1), rspPC: h.rsp.pc });
      setPerformanceProfiling(false);
    }
    expect(states[1]).toEqual(states[0]);
  });

  test('runtime address guard prevents skipping dynamic loads from VI_V_CURRENT_LINE_REG', async () => {
    // Same 3-op loop as RDRAM poll, but base register s0 points to VI registers (0xa4400000).
    const words = [
      iop(decode.OP_LW, 16, 9, 0x10),
      iop(decode.OP_BEQ, 9, 0, -2),
      0,
      iop(decode.OP_ADDIU, 0, 8, 42),
      JR_RA,
      0,
    ];
    const states = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      h.viRegDevice.countPerScanline = 12;
      h.viRegDevice.countPerVbl = 1200;
      h.viRegDevice.mem.set32(0x18, 99);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        cpu.setRegS32Extend(16, 0xa4400000);
        cpu.setRegS32Extend(31, entry + 12);
      };
      init();
      if (compiled) {
        cpu.addEvent('VI Interrupt', 1200, () => {});
        const frag = compileFragmentAt(cpu, entry, 3);
        expect(frag.getCode()).toContain('isIdlePollSafeAddress');
        cpu.removeEvent('VI Interrupt');
      }
      init();
      cpu.addEvent('VI Interrupt', 1190, () => {});
      setPerformanceProfiling(true);
      cpu.run(60);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(42);
      expect(cpu.getRegS32Lo(9)).toBe(2);
      expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
      states.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(states[1]).toEqual(states[0]);
  });
});

describe('Tier 2 self-branch parity and unconditional counter-loop skipping', () => {
  test('all self-targeting NOP-delay branches skip in both interpreter and compiled code', async () => {
    const branches = [
      ['BNE', iop(decode.OP_BNE, 8, 9, -1), cpu => { cpu.setRegS32Extend(8, 1); cpu.setRegS32Extend(9, 2); }],
      ['BEQL', iop(decode.OP_BEQL, 0, 0, -1), () => {}],
      ['BNEL', iop(decode.OP_BNEL, 8, 9, -1), cpu => { cpu.setRegS32Extend(8, 1); cpu.setRegS32Extend(9, 2); }],
      ['BLEZ', iop(decode.OP_BLEZ, 0, 0, -1), () => {}],
      ['BGTZ', iop(decode.OP_BGTZ, 8, 0, -1), cpu => cpu.setRegS32Extend(8, 1)],
      ['BLTZ', iop(decode.OP_REGIMM, 8, decode.REGIMM_BLTZ, -1), cpu => cpu.setRegS32Extend(8, -1)],
      ['BGEZ', iop(decode.OP_REGIMM, 0, decode.REGIMM_BGEZ, -1), () => {}],
      ['BLEZL', iop(decode.OP_BLEZL, 0, 0, -1), () => {}],
      ['BGTZL', iop(decode.OP_BGTZL, 8, 0, -1), cpu => cpu.setRegS32Extend(8, 1)],
      ['BLTZL', iop(decode.OP_REGIMM, 8, decode.REGIMM_BLTZL, -1), cpu => cpu.setRegS32Extend(8, -1)],
      ['BGEZL', iop(decode.OP_REGIMM, 0, decode.REGIMM_BGEZL, -1), () => {}],
      ['BC1F', 0x4500ffff, (_cpu, h) => { h.cpu1.control[31] = 0; }],
      ['BC1T', 0x4501ffff, (_cpu, h) => { h.cpu1.control[31] = 0x00800000; }],
      ['BC1FL', 0x4502ffff, (_cpu, h) => { h.cpu1.control[31] = 0; }],
      ['BC1TL', 0x4503ffff, (_cpu, h) => { h.cpu1.control[31] = 0x00800000; }],
    ];

    for (const [, branchWord, setup] of branches) {
      for (const compiled of [false, true]) {
        const { e, cpu, h, entry } = await createLoopFixture([branchWord, 0]);
        cpu.pc = entry;
        cpu.delayPC = null;
        setup(cpu, h);
        if (compiled) {
          // Keep RSP active during training so interpreter does not skip before compilation.
          h.rsp.halted = false;
          compileFragmentAt(cpu, entry, 2);
          h.rsp.halted = true;
        }
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        setup(cpu, h);
        cpu.addEvent('Wakeup', 200, () => cpu.breakExecution());
        setPerformanceProfiling(true);
        cpu.run(250);
        expect(e.fatalError()).toBeNull();
        expect(performanceProfile.counters.speedHackActivations).toBeGreaterThan(0);
        expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(150);
        setPerformanceProfiling(false);
      }
    }
  });

  test('unconditional 2-op ADDIU/DADDIU counter loops (Resident Evil 2) skip bit-for-bit across even/odd deadlines and wraparound', async () => {
    const cases = [
      {
        name: 'B pc; DADDIU a0, a0, 1 (RE2 idle thread)',
        branch: iop(decode.OP_BEQ, 0, 0, -1),
        delay: iop(decode.OP_DADDIU, 4, 4, 1),
        reg: 4,
        initVal: 0xfffffffffffffff0n, // crosses 64-bit wraparound!
        expected: (init, iters) => BigInt.asUintN(64, init + BigInt(iters)),
      },
      {
        name: 'J pc; ADDIU t0, t0, 3 (32-bit sign-extension wraparound)',
        branch: jump(DEFAULT_PC),
        delay: iop(decode.OP_ADDIU, 8, 8, 3),
        reg: 8,
        initVal: 0x000000007ffffff0n, // crosses 0x7fffffff -> 0xffffffff80000000 sign-extension!
        expected: (init, iters) => BigInt.asUintN(64, BigInt((Number(BigInt.asIntN(32, init)) + iters * 3) | 0)),
      },
      {
        name: 'BEQL r0, r0, -1; DADDIU a0, a0, -1 (self-loop counter)',
        branch: iop(decode.OP_BEQL, 0, 0, -1),
        delay: iop(decode.OP_DADDIU, 4, 4, -1),
        reg: 4,
        initVal: 10n,
        expected: (init, iters) => BigInt.asUintN(64, init - BigInt(iters)),
      },
      {
        name: 'BGEZ r0, -1; ADDIU t0, t0, 1',
        branch: iop(decode.OP_REGIMM, 0, decode.REGIMM_BGEZ, -1),
        delay: iop(decode.OP_ADDIU, 8, 8, 1),
        reg: 8,
        initVal: 5n,
        expected: (init, iters) => BigInt.asUintN(64, BigInt((Number(BigInt.asIntN(32, init)) + iters) | 0)),
      },
    ];

    for (const c of cases) {
      for (const runCycles of [1, 2, 3, 4, 5, 100, 101]) {
        const states = [];
        for (const compiled of [false, true]) {
          const { e, cpu, h, entry } = await createLoopFixture([c.branch, c.delay]);
          cpu.pc = entry;
          cpu.delayPC = null;
          cpu.setRegU64(c.reg, c.initVal);
          if (compiled) {
            h.rsp.halted = false;
            compileFragmentAt(cpu, entry, 2);
            h.rsp.halted = true;
          }
          cpu.pc = entry;
          cpu.delayPC = null;
          cpu.controlCountValue = 0;
          cpu.setRegU64(c.reg, c.initVal);
          setPerformanceProfiling(true);
          cpu.run(runCycles);
          expect(e.fatalError()).toBeNull();
          const expectedIters = Math.floor(runCycles / 2);
          expect(cpu.getRegU64(c.reg)).toBe(c.expected(c.initVal, expectedIters));
          expect(cpu.controlCountValue).toBe(runCycles);
          expect(cpu.pc).toBe(runCycles % 2 === 0 ? entry : entry + 4);
          expect(cpu.delayPC).toBe(runCycles % 2 === 0 ? null : entry);
          if (runCycles >= 100) {
            expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(80);
          }
          states.push(captureState(cpu, h));
          setPerformanceProfiling(false);
        }
        expect(states[1]).toEqual(states[0]);
      }
    }
  });

  test('conditional BNE with ADDIU countdown in delay slot does not skip and exits at exact count', async () => {
    // Resident Evil 2's other site: BNE v0, r0, -1; ADDIU v0, v0, -1
    const words = [
      iop(decode.OP_BNE, 2, 0, -1),
      iop(decode.OP_ADDIU, 2, 2, -1),
      iop(decode.OP_ADDIU, 0, 8, 77),
      JR_RA,
      0,
    ];
    const states = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      cpu.pc = entry;
      cpu.delayPC = null;
      cpu.setRegS32Extend(2, 5);
      if (compiled) {
        compileFragmentAt(cpu, entry, 2);
      }
      cpu.pc = entry;
      cpu.delayPC = null;
      cpu.controlCountValue = 0;
      cpu.setRegS32Extend(2, 5);
      cpu.setRegS32Extend(8, 0);
      cpu.setRegS32Extend(31, entry + 8);
      setPerformanceProfiling(true);
      cpu.run(20);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(77);
      expect(cpu.getRegS32Lo(2)).toBe(-1); // final delay slot decrements 0 -> -1 after untaken BNE
      expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
      states.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(states[1]).toEqual(states[0]);
  });
});

describe('Review regression tests', () => {
  test('RSP halting mid-iteration does not skip before re-reading SP_STATUS_REG (systemtest RSP VRCP)', async () => {
    // Poll SP_STATUS_REG (0xa4040010) until SP_STATUS_HALT (bit 0) is set.
    const words = [
      iop(decode.OP_LW, 16, 8, 0x10),  // LW t0, 0x10(s0)
      iop(decode.OP_ANDI, 8, 8, 1),    // ANDI t0, t0, 1
      iop(decode.OP_BEQ, 8, 0, -3),    // BEQ t0, r0, -3
      0,                               // NOP
      iop(decode.OP_ADDIU, 0, 9, 55),  // ADDIU t1, r0, 55
      JR_RA,
      0,
    ];
    const states = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        cpu.setRegS32Extend(16, 0xa4040000);
        cpu.setRegS32Extend(31, entry + 16);
        // Clear SP_STATUS_HALT and SP_STATUS_INTR_BREAK so BREAK halts silently
        // without setting c.stuffToDo.
        h.spRegDevice.mem.set32(0x10, 0);
        // 5 RSP NOPs + BREAK (step 6, during iteration 2's ANDI/BEQ after LW).
        for (let i = 0; i < 5; i++) {
          h.rsp.imem.set32(i * 4, 0);
        }
        h.rsp.imem.set32(20, 0x0000000d); // BREAK
        h.rsp.pc = 0;
        h.rsp.halted = false;
      };
      init();
      if (compiled) {
        const frag = compileFragmentAt(cpu, entry, 4);
        expect(frag.getCode()).toContain('haltedOps');
        expect(frag.getCode()).toContain('skipIdempotentLoop');
      }
      init();
      setPerformanceProfiling(true);
      // Long cycle budget (no VI interrupts): a buggy mid-iteration skip would
      // burn ~1000 cycles instead of exiting immediately after the RSP halts.
      cpu.run(1000);
      expect(e.fatalError()).toBeNull();
      expect(h.rsp.halted).toBe(true);
      expect(cpu.getRegS32Lo(9)).toBe(55);
      expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
      states.push({ ...captureState(cpu, h), rspPC: h.rsp.pc });
      setPerformanceProfiling(false);
    }
    expect(states[1]).toEqual(states[0]);
  });

  test('non-interrupting event firing inside syncFragmentCycles exits without skipping past it', async () => {
    const words = [
      iop(decode.OP_LW, 16, 2, 0),
      iop(decode.OP_BEQ, 2, 0, -2),
      0,
      iop(decode.OP_ADDIU, 0, 8, 99),
      JR_RA,
      0,
    ];
    const states = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        cpu.setRegS32Extend(16, 0x80003000);
        cpu.setRegS32Extend(31, entry + 12);
        h.ram.set32(0x3000, 0);
      };
      init();
      if (compiled) {
        const frag = compileFragmentAt(cpu, entry, 3);
        expect(frag.getCode()).toContain('skipIdempotentLoop');
      }
      init();
      // Fires at exact cycle 3 (= skipAfterOps) without setting stuffToDo.
      cpu.addEvent('FlagReady', 3, () => {
        h.ram.set32(0x3000, 1);
      });
      setPerformanceProfiling(true);
      cpu.run(100);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(99);
      expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
      states.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(states[1]).toEqual(states[0]);
  });

  test('link-and-branch ops do not false-skip when rs === $ra and preserve exact event timing', async () => {
    // Case 1: BGEZAL $ra, -1; NOP at 0x80001000 with $ra = 1.
    // Iteration 1 takes the branch and writes $ra = 0xffffffff80001008 (< 0),
    // so iteration 2 must fall through without skipping.
    const selfFlipWords = [
      iop(decode.OP_REGIMM, regs.RA, decode.REGIMM_BGEZAL, -1),
      0,
      iop(decode.OP_ADDIU, 0, 8, 77),
      JR_RA,
      0,
    ];
    const flipStates = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(selfFlipWords);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        cpu.setRegS32Extend(regs.RA, 1);
      };
      init();
      if (compiled) {
        compileFragmentAt(cpu, entry, 2);
      }
      init();
      cpu.addEvent('Later', 50, () => {});
      setPerformanceProfiling(true);
      cpu.run(6);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(77);
      expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
      flipStates.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(flipStates[1]).toEqual(flipStates[0]);

    // Case 2: BGEZAL r0, -1; NOP compiled as a self-loop skips via
    // skipIdempotentLoop without overshooting the next event by 1 cycle.
    const idleLinkWords = [
      iop(decode.OP_REGIMM, 0, decode.REGIMM_BGEZAL, -1),
      0,
    ];
    const linkStates = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(idleLinkWords);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
      };
      init();
      if (compiled) {
        const frag = compileFragmentAt(cpu, entry, 2);
        expect(frag.getCode()).toContain('skipIdempotentLoop');
      }
      init();
      let firedAt = -1;
      cpu.addEvent('Wakeup', 200, () => {
        firedAt = cpu.controlCountValue;
        cpu.breakExecution();
      });
      setPerformanceProfiling(true);
      cpu.run(250);
      expect(e.fatalError()).toBeNull();
      expect(firedAt).toBe(200);
      expect(cpu.controlCountValue).toBe(200);
      if (compiled) {
        expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(150);
      }
      linkStates.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(linkStates[1]).toEqual(linkStates[0]);
  });

  test('speedHack does not skip or mutate counters when delayPC is on an unmapped or invalid TLB page', async () => {
    const cases = [
      // Odd page 0x00401000 invalid (TLBLO_V === 0) -> TLBL E_VEC (0x80000180).
      { entryLo1: 0x9d, branchPC: 0x00400ffc, branchPhys: 0x1ffc, delayPC: 0x00401000, vector: 0x80000180 },
      // Next VPN2 0x00402000 unmapped -> TLBL UT_VEC (0x80000000).
      { entryLo1: 0x9f, branchPC: 0x00401ffc, branchPhys: 0x2ffc, delayPC: 0x00402000, vector: 0x80000000 },
    ];
    for (const c of cases) {
      for (const ram0Word of [0, iop(decode.OP_ADDIU, 8, 8, 1)]) {
        const { e, cpu, h } = await createLoopFixture([]);
        // Map even page 0x00400000 -> phys 0x1000, odd page 0x00401000 -> phys 0x2000 (valid or invalid).
        cpu.tlbEntries[0].update(0, 0, 0x00400000n, 0x5f, c.entryLo1);
        h.ram.set32(0x0000, ram0Word);
        h.ram.set32(c.branchPhys, iop(decode.OP_BEQ, 0, 0, -1));
        cpu.pc = c.branchPC;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.setRegS32Extend(8, 123);
        cpu.addEvent('Later', 200, () => {});
        setPerformanceProfiling(true);
        // Execute the branch (1 cycle) and then fetch its faulting delay slot (raises TLBL).
        cpu.run(2);
        expect(e.fatalError()).toBeNull();
        expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
        expect(cpu.getRegS32Lo(8)).toBe(123);
        expect(cpu.pc >>> 0).toBe(c.vector);
        expect(cpu.getControlU32(regs.controlBadVAddr) >>> 0).toBe(c.delayPC);
        expect((cpu.getControlU32(regs.controlCause) >>> 2) & 0x1f).toBe(regs.causeExcCodeTLBL);
        setPerformanceProfiling(false);
      }
    }
  });
});

describe('Tier 3a self-clobbering dynamic loads and in-memory RDRAM counters', () => {
  test('analyzeIdempotentSelfLoop classifies self-clobbering loads, 32/64-bit RDRAM counters, and rejects unsafe variants', () => {
    // Worms Armageddon: LW v0 <- [v1+0x8760]; ADDU v0, v0, a0; LBU v0 <- [v0+0]; BNE v0, r0, -4; NOP
    const worms = analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LW, 3, 2, 0x8760),
      special(decode.SPECIAL_ADDU, 2, 4, 2),
      iop(decode.OP_LBU, 2, 2, 0),
      iop(decode.OP_BNE, 2, 0, -4),
      0,
    ]));
    expect(worms).toEqual({
      kind: 'idempotent',
      skipAfterIterations: 1,
      skipAfterOps: 5,
      dynamicLoadChecks: [{ baseReg: 3, offset: -30880 }],
      inlineLoadChecks: [{ stepIdx: 2, baseReg: 2, offset: 0 }],
    });

    // Saikyou Habu Shougi (normal order): poll [s5] & [s0], increment 32-bit *[s4].
    const shogiNormal = analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LW, 21, 14, 0),     // LW t6 <- [s5+0]
      iop(decode.OP_LW, 16, 15, 0),     // LW t7 <- [s0+0]
      special(decode.SPECIAL_AND, 14, 15, 24),
      iop(decode.OP_BEQL, 24, 0, 1),
      iop(decode.OP_LW, 20, 14, 0),     // LW t6 <- [s4+0]
      iop(decode.OP_ADDIU, 14, 15, 1),  // ADDIU t7 = t6 + 1
      iop(decode.OP_BEQ, 0, 0, -7),
      iop(decode.OP_SW, 20, 15, 0),     // SW t7 -> [s4+0]
    ]));
    expect(shogiNormal).toEqual({
      kind: 'memCounter',
      skipAfterIterations: 1,
      skipAfterOps: 8,
      dynamicLoadChecks: [],
      inlineLoadChecks: [],
      memCounter: {
        is64Bit: false,
        isStatic: false,
        staticAddr: 0,
        baseReg: 20,
        offset: 0,
        delta: 1,
        carriedStoreReg: 0,
        aliasChecks: [
          { isStatic: false, staticAddr: 0, baseReg: 21, offset: 0, size: 4 },
          { isStatic: false, staticAddr: 0, baseReg: 16, offset: 0, size: 4 },
        ],
      },
    });

    // Saikyou Habu Shougi (rotated order): SW before LW/ADDIU.
    const shogiRotated = analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_BEQ, 0, 0, -7),
      iop(decode.OP_SW, 20, 15, 0),     // SW t7 -> [s4+0]
      iop(decode.OP_LW, 21, 14, 0),     // LW t6 <- [s5+0]
      iop(decode.OP_LW, 16, 15, 0),     // LW t7 <- [s0+0]
      special(decode.SPECIAL_AND, 14, 15, 24),
      iop(decode.OP_BEQL, 24, 0, 1),
      iop(decode.OP_LW, 20, 14, 0),     // LW t6 <- [s4+0]
      iop(decode.OP_ADDIU, 14, 15, 1),  // ADDIU t7 = t6 + 1
    ]));
    expect(shogiRotated?.kind).toBe('memCounter');
    expect(shogiRotated?.memCounter?.carriedStoreReg).toBe(15);

    // F1 Pole Position 64: 64-bit big-endian RDRAM counter at 0x800b0150..0x800b0157.
    const f1 = analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LUI, 0, 15, 0x800b),
      iop(decode.OP_LW, 15, 15, 0x0154),
      iop(decode.OP_LUI, 0, 14, 0x800b),
      iop(decode.OP_LW, 14, 14, 0x0150),
      iop(decode.OP_ADDIU, 15, 25, 1),
      iop(decode.OP_SLTIU, 25, 1, 1),
      special(decode.SPECIAL_ADDU, 14, 1, 24),
      iop(decode.OP_LUI, 0, 1, 0x800b),
      iop(decode.OP_SW, 1, 24, 0x0150),
      iop(decode.OP_BEQ, 0, 0, -10),
      iop(decode.OP_SW, 1, 25, 0x0154),
    ]));
    expect(f1).toEqual({
      kind: 'memCounter',
      skipAfterIterations: 1,
      skipAfterOps: 11,
      dynamicLoadChecks: [],
      inlineLoadChecks: [],
      memCounter: {
        is64Bit: true,
        isStatic: true,
        staticAddr: 0x800b0150,
        baseReg: 1,
        offset: 0x0150,
        delta: 1,
        carriedStoreReg: 0,
        aliasChecks: [],
      },
    });

    // Reject: counter value feeds a branch condition.
    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LW, 20, 14, 0),
      iop(decode.OP_ADDIU, 14, 15, 1),
      iop(decode.OP_SW, 20, 15, 0),
      iop(decode.OP_BNE, 15, 17, -4),
      0,
    ]))).toBeNull();

    // Reject: non-adjacent 64-bit stores (+0 and +8).
    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LW, 20, 15, 8),
      iop(decode.OP_LW, 20, 14, 0),
      iop(decode.OP_ADDIU, 15, 25, 1),
      iop(decode.OP_SLTIU, 25, 1, 1),
      special(decode.SPECIAL_ADDU, 14, 1, 24),
      iop(decode.OP_SW, 20, 24, 0),
      iop(decode.OP_BEQ, 0, 0, -7),
      iop(decode.OP_SW, 20, 25, 8),
    ]))).toBeNull();

    // Reject: static counter in MMIO space (not RDRAM).
    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LUI, 0, 8, 0xa404),
      iop(decode.OP_LW, 8, 9, 0x0010),
      iop(decode.OP_ADDIU, 9, 10, 1),
      iop(decode.OP_SW, 8, 10, 0x0010),
      iop(decode.OP_BEQ, 0, 0, -5),
      0,
    ]))).toBeNull();

    // Reject: static polling load aliases static 32-bit counter.
    expect(analyzeIdempotentSelfLoop(stepsFromWords([
      iop(decode.OP_LUI, 0, 8, 0x8001),
      iop(decode.OP_LBU, 8, 11, 0x0002),
      iop(decode.OP_BEQ, 11, 0, -3),
      iop(decode.OP_LW, 8, 9, 0x0000),
      iop(decode.OP_ADDIU, 9, 10, 1),
      iop(decode.OP_SW, 8, 10, 0x0000),
    ]))).toBeNull();
  });

  test('self-clobbering dynamic base load (Worms Armageddon) skips RDRAM polls and rejects VI_V_CURRENT_LINE inline', async () => {
    // LW v0 <- [v1+0]; ADDU v0, v0, a0; LBU v0 <- [v0+0]; BNE v0, r0, -4; NOP
    const words = [
      iop(decode.OP_LW, 3, 2, 0),
      special(decode.SPECIAL_ADDU, 2, 4, 2),
      iop(decode.OP_LBU, 2, 2, 0),
      iop(decode.OP_BNE, 2, 0, -4),
      0,
      iop(decode.OP_ADDIU, 0, 8, 77),
      JR_RA,
      0,
    ];

    // 1. Safe RDRAM target: skips cleanly and matches interpreter bit-for-bit.
    for (const deadline of [5, 11, 200]) {
      const states = [];
      for (const compiled of [false, true]) {
        const { e, cpu, h, entry } = await createLoopFixture(words);
        const init = () => {
          cpu.pc = entry;
          cpu.delayPC = null;
          cpu.controlCountValue = 0;
          cpu.gprU32.fill(0);
          cpu.setRegS32Extend(3, 0x80003000);
          cpu.setRegS32Extend(4, 0x10);
          cpu.setRegS32Extend(31, entry + 20);
          h.ram.set32(0x3000, 0x80003000); // ptr -> 0x80003000 + 0x10 = 0x80003010
          h.ram.set32(0x3010, 0x01000000); // byte 0 = 1 (busy)
        };
        init();
        if (compiled) {
          const frag = compileFragmentAt(cpu, entry, 5);
          expect(frag.getCode()).toContain('idleAddrsSafe');
          expect(frag.getCode()).toContain('skipIdempotentLoop');
        }
        init();
        cpu.addEvent('ClearFlag', deadline, () => {
          h.ram.set32(0x3010, 0);
        });
        setPerformanceProfiling(true);
        cpu.run(deadline + 30);
        expect(e.fatalError()).toBeNull();
        expect(cpu.getRegS32Lo(8)).toBe(77);
        if (compiled && deadline === 200) {
          expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(150);
        }
        states.push(captureState(cpu, h));
        setPerformanceProfiling(false);
      }
      expect(states[1]).toEqual(states[0]);
    }

    // 2. Computed pointer points to VI_V_CURRENT_LINE_REG (0xa4400010): inline check prevents skipping.
    const viWords = [
      iop(decode.OP_LW, 3, 2, 0),
      special(decode.SPECIAL_ADDU, 2, 4, 2),
      iop(decode.OP_LW, 2, 2, 0),
      iop(decode.OP_BEQ, 2, 0, -4),
      0,
      iop(decode.OP_ADDIU, 0, 8, 88),
      JR_RA,
      0,
    ];
    const viStates = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(viWords);
      h.viRegDevice.countPerScanline = 12;
      h.viRegDevice.countPerVbl = 1200;
      h.viRegDevice.mem.set32(0x18, 99);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        cpu.setRegS32Extend(3, 0x80003000);
        cpu.setRegS32Extend(4, 0x10);
        cpu.setRegS32Extend(31, entry + 20);
        h.ram.set32(0x3000, 0xa4400000); // ptr + 0x10 = 0xa4400010 (VI_V_CURRENT_LINE_REG)
      };
      init();
      if (compiled) {
        cpu.addEvent('VI Interrupt', 1200, () => {});
        const frag = compileFragmentAt(cpu, entry, 5);
        expect(frag.getCode()).toContain('idleAddrsSafe');
        cpu.removeEvent('VI Interrupt');
      }
      init();
      cpu.addEvent('VI Interrupt', 1190, () => {});
      setPerformanceProfiling(true);
      cpu.run(60);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(88);
      expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
      viStates.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(viStates[1]).toEqual(viStates[0]);
  });

  test('32-bit RDRAM counter polling loop (Saikyou Habu Shougi) skips bit-for-bit in normal and rotated order, and respects aliasing', async () => {
    const words = [
      iop(decode.OP_LW, 21, 14, 0),     // 0: LW t6 <- [s5+0]
      iop(decode.OP_LW, 16, 15, 0),     // 1: LW t7 <- [s0+0]
      special(decode.SPECIAL_AND, 14, 15, 24), // 2: AND t8 = t6 & t7
      iop(decode.OP_BEQL, 24, 0, 2),    // 3: BEQL t8 == r0 -> step 6 (skipping exit stub at step 5)
      iop(decode.OP_LW, 20, 14, 0),     // 4: delay: LW t6 <- [s4+0]
      iop(decode.OP_BEQ, 0, 0, 3),      // 5: fallthrough exit -> step 9
      iop(decode.OP_ADDIU, 14, 15, 1),  // 6: ADDIU t7 = t6 + 1
      iop(decode.OP_BEQ, 0, 0, -8),     // 7: B -> step 0
      iop(decode.OP_SW, 20, 15, 0),     // 8: delay: SW t7 -> [s4+0]
      iop(decode.OP_ADDIU, 0, 8, 66),   // 9: ADDIU t0 = 66
      JR_RA,                            // 10
      0,                                // 11
    ];

    // Test both normal entry (step 0) and rotated entry (step 7), across wraparound and deadlines.
    for (const rotated of [false, true]) {
      for (const [initCounter, deadline] of [
        [0x7ffffffd, 8],
        [0x7ffffffd, 16],
        [0xfffffffe, 240],
        [0x00000005, 243],
      ]) {
        const states = [];
        for (const compiled of [false, true]) {
          const { e, cpu, h, entry } = await createLoopFixture(words);
          const startPC = rotated ? entry + 28 : entry;
          const init = () => {
            cpu.pc = startPC;
            cpu.delayPC = null;
            cpu.controlCountValue = 0;
            cpu.gprU32.fill(0);
            cpu.setRegS32Extend(21, 0x80003000); // s5 = flag
            cpu.setRegS32Extend(16, 0x80003004); // s0 = mask
            cpu.setRegS32Extend(20, 0x80003008); // s4 = counter
            cpu.setRegS32Extend(15, (initCounter + 1) | 0); // t7 for rotated entry
            cpu.setRegS32Extend(31, entry + 36);
            h.ram.set32(0x3000, 0);
            h.ram.set32(0x3004, 1);
            h.ram.set32(0x3008, initCounter >>> 0);
          };
          init();
          if (compiled) {
            const frag = compileFragmentAt(cpu, startPC, 8);
            expect(frag.getCode()).toContain('skipMemCounterLoop');
          }
          init();
          cpu.addEvent('Wakeup', deadline, () => {
            h.ram.set32(0x3000, 1);
          });
          setPerformanceProfiling(true);
          cpu.run(deadline + 40);
          expect(e.fatalError()).toBeNull();
          expect(cpu.getRegS32Lo(8)).toBe(66);
          if (compiled && deadline >= 240) {
            expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(180);
          }
          states.push(captureState(cpu, h));
          setPerformanceProfiling(false);
        }
        expect(states[1]).toEqual(states[0]);
      }
    }

    // Aliasing test: s4 === s5 (counter aliases polled flag!). Must NOT skip and must exit as soon as bit 0 flips.
    const aliasStates = [];
    for (const compiled of [false, true]) {
      const { e, cpu, h, entry } = await createLoopFixture(words);
      const init = () => {
        cpu.pc = entry;
        cpu.delayPC = null;
        cpu.controlCountValue = 0;
        cpu.gprU32.fill(0);
        cpu.setRegS32Extend(21, 0x80003008); // s5 === s4!
        cpu.setRegS32Extend(16, 0x80003004); // s0 = mask (0x10)
        cpu.setRegS32Extend(20, 0x80003008); // s4 = counter
        cpu.setRegS32Extend(31, entry + 36);
        h.ram.set32(0x3004, 0x10);
        h.ram.set32(0x3008, 0x0c); // 4 increments -> 0x10 -> exits!
      };
      init();
      if (compiled) {
        const frag = compileFragmentAt(cpu, entry, 8);
        expect(frag.getCode()).toContain('isIdlePollSafeAndDisjoint');
      }
      init();
      cpu.addEvent('Later', 500, () => {});
      setPerformanceProfiling(true);
      cpu.run(100);
      expect(e.fatalError()).toBeNull();
      expect(cpu.getRegS32Lo(8)).toBe(66);
      expect(h.ram.getU32(0x3008)).toBe(0x10);
      expect(performanceProfile.counters.speedHackSkippedCycles).toBe(0);
      aliasStates.push(captureState(cpu, h));
      setPerformanceProfiling(false);
    }
    expect(aliasStates[1]).toEqual(aliasStates[0]);
  });

  test('64-bit big-endian RDRAM counter loops (F1 Pole Position 64 / SLTIU & SLTU) skip bit-for-bit across 32-bit and 64-bit wraparound', async () => {
    const sltiuWords = [
      iop(decode.OP_LUI, 0, 15, 0x8000),       // LUI t7, 0x8000
      iop(decode.OP_LW, 15, 15, 0x3004),       // LW t7 <- [0x80003004] (lo)
      iop(decode.OP_LUI, 0, 14, 0x8000),       // LUI t6, 0x8000
      iop(decode.OP_LW, 14, 14, 0x3000),       // LW t6 <- [0x80003000] (hi)
      iop(decode.OP_ADDIU, 15, 25, 1),         // ADDIU t9 = t7 + 1
      iop(decode.OP_SLTIU, 25, 1, 1),          // SLTIU at = (t9 < 1)
      special(decode.SPECIAL_ADDU, 14, 1, 24), // ADDU t8 = t6 + at
      iop(decode.OP_LUI, 0, 1, 0x8000),        // LUI at, 0x8000
      iop(decode.OP_SW, 1, 24, 0x3000),        // SW t8 -> [0x80003000]
      iop(decode.OP_BEQ, 0, 0, -10),           // B -> entry
      iop(decode.OP_SW, 1, 25, 0x3004),        // SW t9 -> [0x80003004]
    ];
    const sltuWords = [
      iop(decode.OP_LUI, 0, 15, 0x8000),
      iop(decode.OP_LW, 15, 15, 0x3004),
      iop(decode.OP_LUI, 0, 14, 0x8000),
      iop(decode.OP_LW, 14, 14, 0x3000),
      iop(decode.OP_ADDIU, 15, 25, 7),
      special(decode.SPECIAL_SLTU, 25, 15, 1), // SLTU at = (t9 < t7)
      special(decode.SPECIAL_ADDU, 14, 1, 24),
      iop(decode.OP_LUI, 0, 1, 0x8000),
      iop(decode.OP_SW, 1, 24, 0x3000),
      iop(decode.OP_BEQ, 0, 0, -10),
      iop(decode.OP_SW, 1, 25, 0x3004),
    ];

    for (const words of [sltiuWords, sltuWords]) {
      for (const [initHi, initLo, runCycles] of [
        [0x00000005, 0xfffffffe, 22],   // short (<= 2 * loopOps)
        [0x00000005, 0xfffffffe, 330],  // crosses 32-bit carry boundary
        [0xffffffff, 0xfffffffc, 335],  // crosses 64-bit wraparound + non-multiple deadline
      ]) {
        const states = [];
        for (const compiled of [false, true]) {
          const { e, cpu, h, entry } = await createLoopFixture(words);
          const init = () => {
            cpu.pc = entry;
            cpu.delayPC = null;
            cpu.controlCountValue = 0;
            cpu.gprU32.fill(0);
            h.ram.set32(0x3000, initHi >>> 0);
            h.ram.set32(0x3004, initLo >>> 0);
          };
          init();
          if (compiled) {
            const frag = compileFragmentAt(cpu, entry, 11);
            expect(frag.getCode()).toContain('skipMemCounterLoop');
          }
          init();
          setPerformanceProfiling(true);
          cpu.run(runCycles);
          expect(e.fatalError()).toBeNull();
          if (compiled && runCycles >= 300) {
            expect(performanceProfile.counters.speedHackSkippedCycles).toBeGreaterThan(250);
          }
          states.push(captureState(cpu, h));
          setPerformanceProfiling(false);
        }
        expect(states[1]).toEqual(states[0]);
      }
    }
  });
});
