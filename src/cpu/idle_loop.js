import * as cpu0reg from './cpu0reg.js';
import {
  COP_BC,
  OP_ADDI, OP_ADDIU, OP_ANDI, OP_BEQ, OP_BEQL, OP_BGTZ, OP_BGTZL,
  OP_BLEZ, OP_BLEZL, OP_BNE, OP_BNEL, OP_COP1, OP_DADDI, OP_DADDIU,
  OP_J, OP_JAL, OP_LB, OP_LBU, OP_LD, OP_LH, OP_LHU, OP_LUI, OP_LW, OP_LWU,
  OP_ORI, OP_REGIMM, OP_SLTI, OP_SLTIU, OP_SPECIAL, OP_XORI,
  REGIMM_BGEZ, REGIMM_BGEZAL, REGIMM_BGEZALL, REGIMM_BGEZL,
  REGIMM_BLTZ, REGIMM_BLTZAL, REGIMM_BLTZALL, REGIMM_BLTZL,
  SPECIAL_ADD, SPECIAL_ADDU, SPECIAL_AND, SPECIAL_DADD, SPECIAL_DADDU,
  SPECIAL_DSLL, SPECIAL_DSLL32, SPECIAL_DSLLV, SPECIAL_DSRA, SPECIAL_DSRA32,
  SPECIAL_DSRAV, SPECIAL_DSRL, SPECIAL_DSRL32, SPECIAL_DSRLV, SPECIAL_DSUB,
  SPECIAL_DSUBU, SPECIAL_JALR, SPECIAL_JR, SPECIAL_NOR, SPECIAL_OR,
  SPECIAL_SLL, SPECIAL_SLLV, SPECIAL_SLT, SPECIAL_SLTU, SPECIAL_SRA,
  SPECIAL_SRAV, SPECIAL_SRL, SPECIAL_SRLV, SPECIAL_SUB, SPECIAL_SUBU,
  SPECIAL_SYNC, SPECIAL_XOR,
  base, copOp, imm, imms, jumpAddress, offset, rd, regImmOp, rs, rt, simpleOp, specialOp,
} from './decode.js';

// Physical addresses of read-pure, event-driven MMIO status registers whose
// values cannot change purely from elapsed CPU cycles while the RSP is halted.
// Excludes cycle-varying registers (VI_V_CURRENT_LINE_REG, AI_LEN_REG,
// DPC_CLOCK_REG) and side-effecting reads (SP_SEMAPHORE_REG).
const SAFE_MMIO_STATUS_ADDRS = new Set([
  0x04040010, // SP_STATUS_REG
  0x04040014, // SP_DMA_FULL_REG
  0x04040018, // SP_DMA_BUSY_REG
  0x0410000c, // DPC_STATUS_REG
  0x04300008, // MI_INTR_REG
  0x0450000c, // AI_STATUS_REG
  0x04600010, // PI_STATUS_REG
  0x04800018, // SI_STATUS_REG
]);

const PURE_FULL_LOAD_OPS = new Set([
  OP_LB, OP_LH, OP_LW, OP_LBU, OP_LHU, OP_LWU, OP_LD,
]);

const PURE_IMM_ALU_OPS = new Set([
  OP_ADDI, OP_ADDIU, OP_SLTI, OP_SLTIU, OP_ANDI, OP_ORI, OP_XORI, OP_DADDI, OP_DADDIU,
]);

const PURE_SHIFT_SA_OPS = new Set([
  SPECIAL_SLL, SPECIAL_SRL, SPECIAL_SRA,
  SPECIAL_DSLL, SPECIAL_DSRL, SPECIAL_DSRA,
  SPECIAL_DSLL32, SPECIAL_DSRL32, SPECIAL_DSRA32,
]);

const PURE_TWO_REG_SPECIAL_OPS = new Set([
  SPECIAL_SLLV, SPECIAL_SRLV, SPECIAL_SRAV,
  SPECIAL_DSLLV, SPECIAL_DSRLV, SPECIAL_DSRAV,
  SPECIAL_ADD, SPECIAL_ADDU, SPECIAL_SUB, SPECIAL_SUBU,
  SPECIAL_AND, SPECIAL_OR, SPECIAL_XOR, SPECIAL_NOR,
  SPECIAL_SLT, SPECIAL_SLTU,
  SPECIAL_DADD, SPECIAL_DADDU, SPECIAL_DSUB, SPECIAL_DSUBU,
]);

/**
 * Returns true if reading `address` is side-effect-free and cannot change
 * between EventQueue events while the RSP is halted.
 * @param {number} address Virtual 32-bit address.
 * @returns {boolean}
 */
export function isIdlePollSafeAddress(address) {
  const u = address >>> 0;
  // In n64js, KUSEG/KSSEG/KSEG3 TLB loads always map to RDRAM.
  if (((u & 0xc0000000) >>> 0) !== 0x80000000) {
    return true;
  }
  const phys = u & 0x1fffffff;
  if (phys < 0x00800000) {
    return true;
  }
  return SAFE_MMIO_STATUS_ADDRS.has(phys);
}

/**
 * Classifies a 2-op self-loop delay slot that is either a NOP or a pure
 * non-trapping self-incrementing counter (`ADDIU`/`DADDIU r, r, imm`).
 * @param {number} instruction
 * @returns {{ kind: 'nop' } | { kind: 'addiu' | 'daddiu', reg: number, delta: number } | null}
 */
export function classifyCounterDelaySlot(instruction) {
  const w = instruction >>> 0;
  if (w === 0) {
    return { kind: 'nop' };
  }
  const op = simpleOp(w);
  if (op === OP_ADDIU || op === OP_DADDIU) {
    const t = rt(w);
    if (t === 0) {
      return { kind: 'nop' };
    }
    if (rs(w) === t) {
      return {
        kind: op === OP_ADDIU ? 'addiu' : 'daddiu',
        reg: t,
        delta: imms(w),
      };
    }
  }
  return null;
}

/**
 * Returns true if `instruction` at `pc` unconditionally branches/jumps to `pc`.
 * @param {number} pc
 * @param {number} instruction
 * @returns {boolean}
 */
export function isUnconditionalSelfBranch(pc, instruction) {
  const w = instruction >>> 0;
  const op = simpleOp(w);
  switch (op) {
    case OP_J:
      return jumpAddress(pc, w) === (pc >>> 0);
    case OP_BEQ:
    case OP_BEQL:
      return offset(w) === -1 && rs(w) === rt(w);
    case OP_BLEZ:
    case OP_BLEZL:
      return offset(w) === -1 && rs(w) === 0;
    case OP_REGIMM: {
      const sub = regImmOp(w);
      return (sub === REGIMM_BGEZ || sub === REGIMM_BGEZL) && offset(w) === -1 && rs(w) === 0;
    }
    default:
      return false;
  }
}

/**
 * Statically analyzes a compiled self-looping fragment's `traceSteps` to
 * determine whether it is a pure idempotent polling/idle loop (or an
 * unconditional 2-op counter loop) that can safely skip whole iterations until
 * the next EventQueue event while the RSP is halted.
 *
 * @param {Array<{ pc: number, instruction: number }>} traceSteps
 * @returns {{
 *   kind: 'idempotent' | 'counter',
 *   skipAfterIterations: number,
 *   skipAfterOps: number,
 *   dynamicLoadChecks: Array<{ baseReg: number, offset: number }>,
 *   counter?: { kind: 'addiu' | 'daddiu', reg: number, delta: number },
 * } | null}
 */
export function analyzeIdempotentSelfLoop(traceSteps) {
  const totalOps = traceSteps.length;
  if (totalOps === 0) {
    return null;
  }

  // First check for a 2-op unconditional self-branch with a pure counter delay
  // slot (e.g., BEQL r0, r0, -1; DADDIU a0, a0, 1) in normal or rotated order.
  if (totalOps === 2) {
    for (const [branchIdx, delayIdx] of [[0, 1], [1, 0]]) {
      const branchStep = traceSteps[branchIdx];
      const delayStep = traceSteps[delayIdx];
      if (((branchStep.pc + 4) >>> 0) === (delayStep.pc >>> 0) &&
          isUnconditionalSelfBranch(branchStep.pc, branchStep.instruction)) {
        const counter = classifyCounterDelaySlot(delayStep.instruction);
        if (counter && counter.kind !== 'nop') {
          return {
            kind: 'counter',
            skipAfterIterations: 1,
            skipAfterOps: 2,
            dynamicLoadChecks: [],
            counter,
          };
        }
      }
    }
  }

  // deps[r] is a 32-bit bitmask of entry registers (1..31) that register r's
  // current value depends on.
  const deps = new Int32Array(32);
  for (let r = 1; r < 32; r++) {
    deps[r] = 1 << r;
  }

  // Track constant address propagation (LUI / ADDIU / ADDI / ORI) to prove
  // static load addresses safe at compile time.
  const staticReg = new Map();
  staticReg.set(0, 0);

  let writtenMask = 0;
  let readBeforeWriteMask = 0;
  // Per-register first and last write step indices, used to confirm dynamic
  // load base registers match their loop-end value.
  const firstWriteStep = new Int32Array(32).fill(-1);
  const lastWriteStep = new Int32Array(32).fill(-1);
  const dynamicLoads = [];

  const markRead = r => {
    if (r !== 0 && (writtenMask & (1 << r)) === 0) {
      readBeforeWriteMask |= 1 << r;
    }
  };

  const writeReg = (r, depMask, stepIdx, staticVal = null) => {
    if (r === 0) {
      return;
    }
    writtenMask |= 1 << r;
    deps[r] = depMask;
    if (firstWriteStep[r] === -1) {
      firstWriteStep[r] = stepIdx;
    }
    lastWriteStep[r] = stepIdx;
    if (staticVal !== null) {
      staticReg.set(r, staticVal >>> 0);
    } else {
      staticReg.delete(r);
    }
  };

  for (let i = 0; i < totalOps; i++) {
    const w = traceSteps[i].instruction >>> 0;
    if (w === 0) {
      continue;
    }
    const op = simpleOp(w);
    if (op === OP_SPECIAL) {
      const fn = specialOp(w);
      if (fn === SPECIAL_SYNC) {
        continue;
      } else if (fn === SPECIAL_JR) {
        markRead(rs(w));
      } else if (fn === SPECIAL_JALR) {
        markRead(rs(w));
        writeReg(rd(w), 0, i);
      } else if (PURE_SHIFT_SA_OPS.has(fn)) {
        const t = rt(w);
        markRead(t);
        writeReg(rd(w), deps[t], i);
      } else if (PURE_TWO_REG_SPECIAL_OPS.has(fn)) {
        const s = rs(w);
        const t = rt(w);
        markRead(s);
        markRead(t);
        writeReg(rd(w), deps[s] | deps[t], i);
      } else {
        return null;
      }
    } else if (op === OP_REGIMM) {
      const sub = regImmOp(w);
      if (sub === REGIMM_BLTZ || sub === REGIMM_BGEZ ||
          sub === REGIMM_BLTZL || sub === REGIMM_BGEZL) {
        markRead(rs(w));
      } else if (sub === REGIMM_BLTZAL || sub === REGIMM_BGEZAL ||
                 sub === REGIMM_BLTZALL || sub === REGIMM_BGEZALL) {
        markRead(rs(w));
        writeReg(cpu0reg.RA, 0, i);
      } else {
        return null;
      }
    } else if (op === OP_J) {
      // Unconditional jump: no register reads or writes.
    } else if (op === OP_JAL) {
      writeReg(cpu0reg.RA, 0, i);
    } else if (op === OP_BEQ || op === OP_BNE || op === OP_BEQL || op === OP_BNEL) {
      markRead(rs(w));
      markRead(rt(w));
    } else if (op === OP_BLEZ || op === OP_BGTZ || op === OP_BLEZL || op === OP_BGTZL) {
      markRead(rs(w));
    } else if (op === OP_LUI) {
      writeReg(rt(w), 0, i, (imm(w) << 16) >>> 0);
    } else if (PURE_IMM_ALU_OPS.has(op)) {
      const s = rs(w);
      const t = rt(w);
      markRead(s);
      let staticVal = null;
      if (staticReg.has(s)) {
        if (op === OP_ADDIU || op === OP_ADDI) {
          staticVal = (staticReg.get(s) + imms(w)) >>> 0;
        } else if (op === OP_ORI) {
          staticVal = (staticReg.get(s) | imm(w)) >>> 0;
        }
      }
      writeReg(t, deps[s], i, staticVal);
    } else if (PURE_FULL_LOAD_OPS.has(op)) {
      const b = base(w);
      const t = rt(w);
      const off = imms(w);
      markRead(b);
      if (staticReg.has(b)) {
        const addr = (staticReg.get(b) + off) >>> 0;
        if (!isIdlePollSafeAddress(addr)) {
          return null;
        }
      } else {
        dynamicLoads.push({ stepIdx: i, baseReg: b, offset: off });
      }
      writeReg(t, deps[b], i);
    } else if (op === OP_COP1) {
      // Only COP1 conditional branches (BC1F/BC1T/BC1FL/BC1TL); since no COP1
      // mutations are allowed in the loop, FPCSR_C is loop-invariant.
      if (copOp(w) !== COP_BC || ((w >>> 18) & 0x7) !== 0) {
        return null;
      }
    } else {
      return null;
    }
  }

  // Verify acyclicity of the dependency subgraph induced on writtenMask and
  // compute its topological depth. Any loop-carried register cycle (counters,
  // pointer increments, pointer chasing) fails here.
  let remaining = writtenMask;
  let depth = 0;
  while (remaining !== 0) {
    let resolved = 0;
    for (let r = 1; r < 32; r++) {
      const bit = 1 << r;
      if ((remaining & bit) !== 0 && (deps[r] & remaining) === 0) {
        resolved |= bit;
      }
    }
    if (resolved === 0) {
      return null;
    }
    remaining &= ~resolved;
    depth++;
  }

  // Verify every dynamic load's base register equals its loop-end value after
  // convergence so a single end-of-iteration check validates the exact address.
  // This holds whenever `b` is not overwritten at/after `stepIdx`, OR `b` is
  // never written at/before `stepIdx` (so iteration 2+ reads the loop-end value).
  const dynamicLoadChecks = [];
  const seenCheckKeys = new Set();
  for (const load of dynamicLoads) {
    const b = load.baseReg;
    const writtenAtOrBefore = firstWriteStep[b] !== -1 && firstWriteStep[b] <= load.stepIdx;
    const writtenAtOrAfter = lastWriteStep[b] >= load.stepIdx;
    if (writtenAtOrBefore && writtenAtOrAfter) {
      return null;
    }
    const key = `${b}:${load.offset}`;
    if (!seenCheckKeys.has(key)) {
      seenCheckKeys.add(key);
      dynamicLoadChecks.push({ baseReg: b, offset: load.offset });
    }
  }

  const hasReadBeforeWrite = (readBeforeWriteMask & writtenMask) !== 0;
  const skipAfterIterations = Math.max(1, depth + (hasReadBeforeWrite ? 1 : 0));
  return {
    kind: 'idempotent',
    skipAfterIterations,
    skipAfterOps: skipAfterIterations * totalOps,
    dynamicLoadChecks,
  };
}
