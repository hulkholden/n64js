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

const NOP_DELAY_SLOT = Object.freeze({ kind: 'nop' });
const EMPTY_DYNAMIC_LOAD_CHECKS = Object.freeze([]);

// Reusable module-level scratch buffers for synchronous analyzeIdempotentSelfLoop
// calls so rejected self-loops allocate zero heap objects and accepted loops
// avoid transient typed-array, Map, Set, closure, and string allocations.
const scratchDeps = new Int32Array(32);
const scratchStaticVals = new Uint32Array(32);
const scratchFirstWriteStep = new Int32Array(32);
const scratchLastWriteStep = new Int32Array(32);
let scratchDynLoadSteps = new Int32Array(64);
let scratchDynLoadBases = new Uint8Array(64);
let scratchDynLoadOffsets = new Int16Array(64);
const scratchState = {
  writtenMask: 0,
  readBeforeWriteMask: 0,
  staticMask: 1,
};

function ensureDynamicLoadCapacity(needed) {
  if (needed <= scratchDynLoadSteps.length) {
    return;
  }
  let nextCap = scratchDynLoadSteps.length;
  while (nextCap < needed) {
    nextCap *= 2;
  }
  const nextSteps = new Int32Array(nextCap);
  const nextBases = new Uint8Array(nextCap);
  const nextOffsets = new Int16Array(nextCap);
  nextSteps.set(scratchDynLoadSteps);
  nextBases.set(scratchDynLoadBases);
  nextOffsets.set(scratchDynLoadOffsets);
  scratchDynLoadSteps = nextSteps;
  scratchDynLoadBases = nextBases;
  scratchDynLoadOffsets = nextOffsets;
}

function markRead(r) {
  if (r !== 0 && (scratchState.writtenMask & (1 << r)) === 0) {
    scratchState.readBeforeWriteMask |= 1 << r;
  }
}

function writeReg(r, depMask, stepIdx, hasStatic = false, staticVal = 0) {
  if (r === 0) {
    return;
  }
  const bit = 1 << r;
  scratchState.writtenMask |= bit;
  scratchDeps[r] = depMask;
  if (scratchFirstWriteStep[r] === -1) {
    scratchFirstWriteStep[r] = stepIdx;
  }
  scratchLastWriteStep[r] = stepIdx;
  if (hasStatic) {
    scratchState.staticMask |= bit;
    scratchStaticVals[r] = staticVal >>> 0;
  } else {
    scratchState.staticMask &= ~bit;
  }
}

/**
 * Returns true if reading `address` is side-effect-free and cannot change
 * between EventQueue events while the RSP is halted.
 * Excludes cycle-varying registers (VI_V_CURRENT_LINE_REG, AI_LEN_REG,
 * DPC_CLOCK_REG) and side-effecting reads (SP_SEMAPHORE_REG).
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
  switch (phys) {
    case 0x04040010: // SP_STATUS_REG
    case 0x04040014: // SP_DMA_FULL_REG
    case 0x04040018: // SP_DMA_BUSY_REG
    case 0x0410000c: // DPC_STATUS_REG
    case 0x04300008: // MI_INTR_REG
    case 0x0450000c: // AI_STATUS_REG
    case 0x04600010: // PI_STATUS_REG
    case 0x04800018: // SI_STATUS_REG
      return true;
    default:
      return false;
  }
}

/**
 * Classifies a 2-op self-loop delay slot that is either a NOP or a pure
 * non-trapping self-incrementing counter (`ADDIU`/`DADDIU r, r, imm`).
 * Pass a reusable `out` object on hot paths to avoid heap allocations.
 * @param {number} instruction
 * @param {{ kind: string, reg: number, delta: number } | null} [out]
 * @returns {{ kind: 'nop' } | { kind: 'addiu' | 'daddiu', reg: number, delta: number } | null}
 */
export function classifyCounterDelaySlot(instruction, out = null) {
  const w = instruction >>> 0;
  if (w === 0) {
    return NOP_DELAY_SLOT;
  }
  const op = simpleOp(w);
  if (op === OP_ADDIU || op === OP_DADDIU) {
    const t = rt(w);
    if (t === 0) {
      return NOP_DELAY_SLOT;
    }
    if (rs(w) === t) {
      const kind = op === OP_ADDIU ? 'addiu' : 'daddiu';
      const delta = imms(w);
      if (out) {
        out.kind = kind;
        out.reg = t;
        out.delta = delta;
        return out;
      }
      return { kind, reg: t, delta };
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
    for (let branchIdx = 0; branchIdx < 2; branchIdx++) {
      const delayIdx = 1 - branchIdx;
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
            dynamicLoadChecks: EMPTY_DYNAMIC_LOAD_CHECKS,
            counter,
          };
        }
      }
    }
  }

  // scratchDeps[r] is a 32-bit bitmask of entry registers (1..31) that
  // register r's current value depends on.
  scratchDeps[0] = 0;
  for (let r = 1; r < 32; r++) {
    scratchDeps[r] = 1 << r;
  }

  // Track constant address propagation (LUI / ADDIU / ADDI / ORI) via a
  // 32-bit validity bitmask + Uint32Array to prove static load addresses safe
  // at compile time without allocating a Map.
  scratchStaticVals[0] = 0;
  scratchState.writtenMask = 0;
  scratchState.readBeforeWriteMask = 0;
  scratchState.staticMask = 1;

  // Per-register first and last write step indices, used to confirm dynamic
  // load base registers match their loop-end value.
  scratchFirstWriteStep.fill(-1);
  scratchLastWriteStep.fill(-1);
  let dynLoadCount = 0;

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
        writeReg(rd(w), scratchDeps[t], i);
      } else if (PURE_TWO_REG_SPECIAL_OPS.has(fn)) {
        const s = rs(w);
        const t = rt(w);
        markRead(s);
        markRead(t);
        writeReg(rd(w), scratchDeps[s] | scratchDeps[t], i);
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
      writeReg(rt(w), 0, i, true, (imm(w) << 16) >>> 0);
    } else if (PURE_IMM_ALU_OPS.has(op)) {
      const s = rs(w);
      const t = rt(w);
      markRead(s);
      let hasStatic = false;
      let staticVal = 0;
      if ((scratchState.staticMask & (1 << s)) !== 0) {
        if (op === OP_ADDIU || op === OP_ADDI) {
          hasStatic = true;
          staticVal = (scratchStaticVals[s] + imms(w)) >>> 0;
        } else if (op === OP_ORI) {
          hasStatic = true;
          staticVal = (scratchStaticVals[s] | imm(w)) >>> 0;
        }
      }
      writeReg(t, scratchDeps[s], i, hasStatic, staticVal);
    } else if (PURE_FULL_LOAD_OPS.has(op)) {
      const b = base(w);
      const t = rt(w);
      const off = imms(w);
      markRead(b);
      if ((scratchState.staticMask & (1 << b)) !== 0) {
        const addr = (scratchStaticVals[b] + off) >>> 0;
        if (!isIdlePollSafeAddress(addr)) {
          return null;
        }
      } else {
        ensureDynamicLoadCapacity(dynLoadCount + 1);
        scratchDynLoadSteps[dynLoadCount] = i;
        scratchDynLoadBases[dynLoadCount] = b;
        scratchDynLoadOffsets[dynLoadCount] = off;
        dynLoadCount++;
      }
      writeReg(t, scratchDeps[b], i);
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
  let remaining = scratchState.writtenMask;
  let depth = 0;
  while (remaining !== 0) {
    let resolved = 0;
    for (let r = 1; r < 32; r++) {
      const bit = 1 << r;
      if ((remaining & bit) !== 0 && (scratchDeps[r] & remaining) === 0) {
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
  let dynamicLoadChecks = EMPTY_DYNAMIC_LOAD_CHECKS;
  if (dynLoadCount > 0) {
    dynamicLoadChecks = [];
    for (let i = 0; i < dynLoadCount; i++) {
      const stepIdx = scratchDynLoadSteps[i];
      const b = scratchDynLoadBases[i];
      const off = scratchDynLoadOffsets[i];
      const writtenAtOrBefore = scratchFirstWriteStep[b] !== -1 && scratchFirstWriteStep[b] <= stepIdx;
      const writtenAtOrAfter = scratchLastWriteStep[b] >= stepIdx;
      if (writtenAtOrBefore && writtenAtOrAfter) {
        return null;
      }
      let duplicate = false;
      for (let j = 0; j < dynamicLoadChecks.length; j++) {
        const existing = dynamicLoadChecks[j];
        if (existing.baseReg === b && existing.offset === off) {
          duplicate = true;
          break;
        }
      }
      if (!duplicate) {
        dynamicLoadChecks.push({ baseReg: b, offset: off });
      }
    }
  }

  const hasReadBeforeWrite = (scratchState.readBeforeWriteMask & scratchState.writtenMask) !== 0;
  const skipAfterIterations = Math.max(1, depth + (hasReadBeforeWrite ? 1 : 0));
  return {
    kind: 'idempotent',
    skipAfterIterations,
    skipAfterOps: skipAfterIterations * totalOps,
    dynamicLoadChecks,
  };
}
