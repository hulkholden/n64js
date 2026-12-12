import * as cpu0reg from './cpu0reg.js';
import {
  COP_BC,
  OP_ADDI, OP_ADDIU, OP_ANDI, OP_BEQ, OP_BEQL, OP_BGTZ, OP_BGTZL,
  OP_BLEZ, OP_BLEZL, OP_BNE, OP_BNEL, OP_COP1, OP_DADDI, OP_DADDIU,
  OP_J, OP_JAL, OP_LB, OP_LBU, OP_LD, OP_LH, OP_LHU, OP_LUI, OP_LW, OP_LWU,
  OP_ORI, OP_REGIMM, OP_SLTI, OP_SLTIU, OP_SPECIAL, OP_SW, OP_XORI,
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
const EMPTY_INLINE_LOAD_CHECKS = Object.freeze([]);
const EMPTY_ALIAS_CHECKS = Object.freeze([]);

// Symbolic value tags for the 2-pass in-memory counter evaluator.
const SYM_CLEAN = 0;
const SYM_LO = 1;
const SYM_HI = 2;
const SYM_LO_INC = 3;
const SYM_CARRY = 4;
const SYM_HI_INC = 5;

// Reusable module-level scratch buffers for synchronous analyzeIdempotentSelfLoop
// calls so rejected self-loops allocate zero heap objects and accepted loops
// avoid transient typed-array, Map, Set, closure, and string allocations.
const scratchDeps = new Int32Array(32);
const scratchStaticVals = new Uint32Array(32);
const scratchFirstWriteStep = new Int32Array(32);
const scratchLastWriteStep = new Int32Array(32);
const scratchSym = new Uint8Array(32);
const scratchStepRegs = { r1: 0, r2: 0, dst: 0 };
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
 * determine whether it is a pure idempotent polling/idle loop, an
 * unconditional 2-op counter loop, or an in-memory 32/64-bit RDRAM counter
 * idle loop that can safely skip whole iterations until the next EventQueue
 * event while the RSP is halted.
 *
 * @param {Array<{ pc: number, instruction: number }>} traceSteps
 * @returns {{
 *   kind: 'idempotent' | 'counter' | 'memCounter',
 *   skipAfterIterations: number,
 *   skipAfterOps: number,
 *   dynamicLoadChecks: Array<{ baseReg: number, offset: number }>,
 *   inlineLoadChecks: Array<{ stepIdx: number, baseReg: number, offset: number }>,
 *   counter?: { kind: 'addiu' | 'daddiu', reg: number, delta: number },
 *   memCounter?: {
 *     is64Bit: boolean,
 *     isStatic: boolean,
 *     staticAddr: number,
 *     baseReg: number,
 *     offset: number,
 *     delta: number,
 *     carriedStoreReg: number,
 *     aliasChecks: Array<{ isStatic: boolean, staticAddr: number, baseReg: number, offset: number, size: number }>,
 *   },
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
            inlineLoadChecks: EMPTY_INLINE_LOAD_CHECKS,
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

  // Per-register first and last write step indices, used to determine whether
  // dynamic load base registers can be validated once at loop end or inline.
  scratchFirstWriteStep.fill(-1);
  scratchLastWriteStep.fill(-1);
  let dynLoadCount = 0;
  let swCount = 0;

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
    } else if (op === OP_SW) {
      if (swCount >= 2) {
        return null;
      }
      markRead(base(w));
      markRead(rt(w));
      swCount++;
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

  const hasReadBeforeWrite = (scratchState.readBeforeWriteMask & scratchState.writtenMask) !== 0;
  const skipAfterIterations = Math.max(1, depth + (hasReadBeforeWrite ? 1 : 0));

  if (swCount > 0) {
    return analyzeMemCounterSelfLoop(traceSteps, swCount, skipAfterIterations);
  }

  // Partition dynamic loads into:
  // 1. `dynamicLoadChecks`: base register equals its loop-end value after
  //    convergence, so a single end-of-iteration check validates the address.
  // 2. `inlineLoadChecks`: base register is both computed before and clobbered
  //    at/after `stepIdx` (e.g., `LW v0 <- [v1+off]; ADDU v0, v0, a0; LBU v0 <- [v0+0]`),
  //    so it must be validated inline immediately before `stepIdx`.
  let dynamicLoadChecks = EMPTY_DYNAMIC_LOAD_CHECKS;
  let inlineLoadChecks = EMPTY_INLINE_LOAD_CHECKS;
  if (dynLoadCount > 0) {
    for (let i = 0; i < dynLoadCount; i++) {
      const stepIdx = scratchDynLoadSteps[i];
      const b = scratchDynLoadBases[i];
      const off = scratchDynLoadOffsets[i];
      const writtenAtOrBefore = scratchFirstWriteStep[b] !== -1 && scratchFirstWriteStep[b] <= stepIdx;
      const writtenAtOrAfter = scratchLastWriteStep[b] >= stepIdx;
      if (writtenAtOrBefore && writtenAtOrAfter) {
        if (inlineLoadChecks === EMPTY_INLINE_LOAD_CHECKS) {
          inlineLoadChecks = [];
        }
        inlineLoadChecks.push({ stepIdx, baseReg: b, offset: off });
      } else {
        if (dynamicLoadChecks === EMPTY_DYNAMIC_LOAD_CHECKS) {
          dynamicLoadChecks = [];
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
  }

  return {
    kind: 'idempotent',
    skipAfterIterations,
    skipAfterOps: skipAfterIterations * totalOps,
    dynamicLoadChecks,
    inlineLoadChecks,
  };
}

// Decodes source registers (r1, r2) and destination register (dst) for any
// instruction accepted by analyzeIdempotentSelfLoop.
function decodeStepRegs(w, out) {
  out.r1 = 0;
  out.r2 = 0;
  out.dst = 0;
  if (w === 0) {
    return;
  }
  const op = simpleOp(w);
  if (op === OP_SPECIAL) {
    const fn = specialOp(w);
    if (fn === SPECIAL_SYNC) {
      return;
    } else if (fn === SPECIAL_JR) {
      out.r1 = rs(w);
    } else if (fn === SPECIAL_JALR) {
      out.r1 = rs(w);
      out.dst = rd(w);
    } else if (PURE_SHIFT_SA_OPS.has(fn)) {
      out.r1 = rt(w);
      out.dst = rd(w);
    } else {
      out.r1 = rs(w);
      out.r2 = rt(w);
      out.dst = rd(w);
    }
  } else if (op === OP_REGIMM) {
    out.r1 = rs(w);
    const sub = regImmOp(w);
    if (sub === REGIMM_BLTZAL || sub === REGIMM_BGEZAL ||
        sub === REGIMM_BLTZALL || sub === REGIMM_BGEZALL) {
      out.dst = cpu0reg.RA;
    }
  } else if (op === OP_JAL) {
    out.dst = cpu0reg.RA;
  } else if (op === OP_BEQ || op === OP_BNE || op === OP_BEQL || op === OP_BNEL) {
    out.r1 = rs(w);
    out.r2 = rt(w);
  } else if (op === OP_BLEZ || op === OP_BGTZ || op === OP_BLEZL || op === OP_BGTZL) {
    out.r1 = rs(w);
  } else if (op === OP_LUI) {
    out.dst = rt(w);
  } else if (PURE_IMM_ALU_OPS.has(op)) {
    out.r1 = rs(w);
    out.dst = rt(w);
  } else if (PURE_FULL_LOAD_OPS.has(op)) {
    out.r1 = base(w);
    out.dst = rt(w);
  } else if (op === OP_SW) {
    out.r1 = base(w);
    out.r2 = rt(w);
  }
}

function loadOpSize(op) {
  switch (op) {
    case OP_LD:
      return 8;
    case OP_LW:
    case OP_LWU:
      return 4;
    case OP_LH:
    case OP_LHU:
      return 2;
    default:
      return 1;
  }
}

function isStaticRDRAMWordAddr(addr, is64Bit) {
  const u = addr >>> 0;
  if (((u & 0xc0000000) >>> 0) !== 0x80000000 || (u & 3) !== 0) {
    return false;
  }
  return (u & 0x1fffffff) + (is64Bit ? 8 : 4) <= 0x00800000;
}

function sameAddr(a, b) {
  return a.isStatic === b.isStatic && (a.isStatic ? a.addr === b.addr : (a.base === b.base && a.off === b.off));
}

function isAddrPlus4(hi, lo) {
  return hi.isStatic === lo.isStatic &&
    (hi.isStatic ? (((hi.addr + 4) >>> 0) === lo.addr) : (hi.base === lo.base && hi.off + 4 === lo.off));
}

// Recognizes 32-bit (`*p += delta`, normal or rotated) and 64-bit big-endian
// (`(*hi, *lo) += delta` via ADDIU + SLTIU/SLTU carry + ADDU) RDRAM counter
// idle loops using a single 2-pass symbolic abstract walk across the back-edge.
function analyzeMemCounterSelfLoop(traceSteps, swCount, skipAfterIterations) {
  const totalOps = traceSteps.length;
  const writtenMask = scratchState.writtenMask;

  // Pass 0: collect address expressions for all loads and the 1-2 SW stores.
  scratchStaticVals[0] = 0;
  let staticMask = 1;
  const stores = [];
  const loads = [];
  for (let i = 0; i < totalOps; i++) {
    const w = traceSteps[i].instruction >>> 0;
    if (w === 0) {
      continue;
    }
    const op = simpleOp(w);
    if (op === OP_LUI) {
      const t = rt(w);
      if (t !== 0) {
        staticMask |= 1 << t;
        scratchStaticVals[t] = (imm(w) << 16) >>> 0;
      }
    } else if (PURE_IMM_ALU_OPS.has(op)) {
      const s = rs(w);
      const t = rt(w);
      if (t !== 0) {
        if ((staticMask & (1 << s)) !== 0 && (op === OP_ADDIU || op === OP_ADDI)) {
          staticMask |= 1 << t;
          scratchStaticVals[t] = (scratchStaticVals[s] + imms(w)) >>> 0;
        } else if ((staticMask & (1 << s)) !== 0 && op === OP_ORI) {
          staticMask |= 1 << t;
          scratchStaticVals[t] = (scratchStaticVals[s] | imm(w)) >>> 0;
        } else {
          staticMask &= ~(1 << t);
        }
      }
    } else if (PURE_FULL_LOAD_OPS.has(op)) {
      const b = base(w);
      const t = rt(w);
      const off = imms(w);
      const isStatic = (staticMask & (1 << b)) !== 0;
      loads.push({ step: i, op, dst: t, isStatic, addr: isStatic ? ((scratchStaticVals[b] + off) >>> 0) : 0, base: b, off });
      if (t !== 0) {
        staticMask &= ~(1 << t);
      }
    } else if (op === OP_SW) {
      const b = base(w);
      const valReg = rt(w);
      const off = imms(w);
      const isStatic = (staticMask & (1 << b)) !== 0;
      if (valReg === 0 || (!isStatic && (writtenMask & (1 << b)) !== 0)) {
        return null;
      }
      stores.push({ step: i, valReg, isStatic, addr: isStatic ? ((scratchStaticVals[b] + off) >>> 0) : 0, base: b, off });
    } else {
      decodeStepRegs(w, scratchStepRegs);
      if (scratchStepRegs.dst !== 0) {
        staticMask &= ~(1 << scratchStepRegs.dst);
      }
    }
  }

  // Identify counter target store(s) and matching LW load(s).
  let is64Bit = false;
  let swHi = null;
  let swLo;
  if (swCount === 1) {
    swLo = stores[0];
    if (swLo.isStatic && !isStaticRDRAMWordAddr(swLo.addr, false)) {
      return null;
    }
  } else if (isAddrPlus4(stores[0], stores[1])) {
    is64Bit = true;
    swHi = stores[0];
    swLo = stores[1];
  } else if (isAddrPlus4(stores[1], stores[0])) {
    is64Bit = true;
    swHi = stores[1];
    swLo = stores[0];
  } else {
    return null;
  }
  if (is64Bit && swHi.isStatic && !isStaticRDRAMWordAddr(swHi.addr, true)) {
    return null;
  }

  let lwLo = null;
  let lwHi = null;
  for (let i = 0; i < loads.length; i++) {
    const load = loads[i];
    if (sameAddr(load, swLo)) {
      if (load.op !== OP_LW || load.dst === 0 || lwLo !== null) {
        return null;
      }
      lwLo = load;
    } else if (is64Bit && sameAddr(load, swHi)) {
      if (load.op !== OP_LW || load.dst === 0 || lwHi !== null) {
        return null;
      }
      lwHi = load;
    }
  }
  if (lwLo === null || (is64Bit && (lwHi === null || lwHi.step >= swHi.step || lwLo.step >= swLo.step))) {
    return null;
  }

  const rotated = !is64Bit && swLo.step < lwLo.step;
  const carriedStoreReg = rotated ? swLo.valReg : 0;

  // 2-pass symbolic evaluation across the loop back-edge proves exact counter
  // arithmetic, absence of clobbers, and zero interference with any branch,
  // load/store address, or unrelated ALU instruction.
  scratchSym.fill(SYM_CLEAN);
  let delta = 0;
  let verifiedLoSw = false;
  let verifiedHiSw = !is64Bit;

  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < totalOps; i++) {
      const w = traceSteps[i].instruction >>> 0;
      if (w === 0) {
        continue;
      }
      const op = simpleOp(w);

      if (i === lwLo.step) {
        if (scratchSym[base(w)] !== SYM_CLEAN) {
          return null;
        }
        scratchSym[lwLo.dst] = SYM_LO;
        continue;
      }
      if (is64Bit && i === lwHi.step) {
        if (scratchSym[base(w)] !== SYM_CLEAN) {
          return null;
        }
        scratchSym[lwHi.dst] = SYM_HI;
        continue;
      }
      if (i === swLo.step) {
        if (scratchSym[base(w)] !== SYM_CLEAN) {
          return null;
        }
        if (!(rotated && pass === 0)) {
          if (scratchSym[swLo.valReg] !== SYM_LO_INC) {
            return null;
          }
          if (pass === 1) {
            verifiedLoSw = true;
          }
        }
        continue;
      }
      if (is64Bit && i === swHi.step) {
        if (scratchSym[base(w)] !== SYM_CLEAN || scratchSym[swHi.valReg] !== SYM_HI_INC) {
          return null;
        }
        if (pass === 1) {
          verifiedHiSw = true;
        }
        continue;
      }
      if (op === OP_ADDIU && scratchSym[rs(w)] === SYM_LO) {
        const d = imms(w);
        const t = rt(w);
        if (t === 0 || d === 0 || (is64Bit && d <= 0) || (delta !== 0 && delta !== d)) {
          return null;
        }
        delta = d;
        scratchSym[t] = SYM_LO_INC;
        continue;
      }
      if (is64Bit && op === OP_SLTIU && scratchSym[rs(w)] === SYM_LO_INC && imm(w) === delta && rt(w) !== 0) {
        scratchSym[rt(w)] = SYM_CARRY;
        continue;
      }
      if (is64Bit && op === OP_SPECIAL) {
        const fn = specialOp(w);
        const s = rs(w);
        const t = rt(w);
        const d = rd(w);
        if (fn === SPECIAL_SLTU && d !== 0 && scratchSym[s] === SYM_LO_INC && scratchSym[t] === SYM_LO) {
          scratchSym[d] = SYM_CARRY;
          continue;
        }
        if (fn === SPECIAL_ADDU && d !== 0 &&
            ((scratchSym[s] === SYM_HI && scratchSym[t] === SYM_CARRY) ||
             (scratchSym[s] === SYM_CARRY && scratchSym[t] === SYM_HI))) {
          scratchSym[d] = SYM_HI_INC;
          continue;
        }
      }

      decodeStepRegs(w, scratchStepRegs);
      if ((scratchStepRegs.r1 !== 0 && scratchSym[scratchStepRegs.r1] !== SYM_CLEAN) ||
          (scratchStepRegs.r2 !== 0 && scratchSym[scratchStepRegs.r2] !== SYM_CLEAN)) {
        return null;
      }
      if (scratchStepRegs.dst !== 0) {
        scratchSym[scratchStepRegs.dst] = SYM_CLEAN;
      }
    }
  }

  if (delta === 0 || !verifiedLoSw || !verifiedHiSw) {
    return null;
  }

  // Validate all non-counter loads: each must be safe and disjoint from the counter.
  const counterTarget = is64Bit ? swHi : swLo;
  const counterSize = is64Bit ? 8 : 4;
  const counterPhys = counterTarget.isStatic ? (counterTarget.addr & 0x1fffffff) : -1;
  let aliasChecks = EMPTY_ALIAS_CHECKS;

  for (let i = 0; i < loads.length; i++) {
    const load = loads[i];
    if (load === lwLo || load === lwHi) {
      continue;
    }
    const size = loadOpSize(load.op);
    if (load.isStatic) {
      if (!isIdlePollSafeAddress(load.addr)) {
        return null;
      }
      if (counterTarget.isStatic && (((load.addr >>> 0) & 0xc0000000) >>> 0) === 0x80000000) {
        const loadPhys = load.addr & 0x1fffffff;
        if (loadPhys < 0x00800000 && loadPhys + size > counterPhys && loadPhys < counterPhys + counterSize) {
          return null;
        }
        continue;
      }
      if (aliasChecks === EMPTY_ALIAS_CHECKS) {
        aliasChecks = [];
      }
      aliasChecks.push({ isStatic: true, staticAddr: load.addr, baseReg: 0, offset: 0, size });
    } else {
      const writtenAtOrBefore = scratchFirstWriteStep[load.base] !== -1 && scratchFirstWriteStep[load.base] <= load.step;
      const writtenAtOrAfter = scratchLastWriteStep[load.base] >= load.step;
      if (writtenAtOrBefore && writtenAtOrAfter) {
        return null;
      }
      if (aliasChecks === EMPTY_ALIAS_CHECKS) {
        aliasChecks = [];
      }
      let dup = false;
      for (let j = 0; j < aliasChecks.length; j++) {
        const ex = aliasChecks[j];
        if (!ex.isStatic && ex.baseReg === load.base && ex.offset === load.off) {
          if (size > ex.size) {
            ex.size = size;
          }
          dup = true;
          break;
        }
      }
      if (!dup) {
        aliasChecks.push({ isStatic: false, staticAddr: 0, baseReg: load.base, offset: load.off, size });
      }
    }
  }

  return {
    kind: 'memCounter',
    skipAfterIterations,
    skipAfterOps: skipAfterIterations * totalOps,
    dynamicLoadChecks: EMPTY_DYNAMIC_LOAD_CHECKS,
    inlineLoadChecks: EMPTY_INLINE_LOAD_CHECKS,
    memCounter: {
      is64Bit,
      isStatic: counterTarget.isStatic,
      staticAddr: counterTarget.addr,
      baseReg: counterTarget.base,
      offset: counterTarget.off,
      delta,
      carriedStoreReg,
      aliasChecks,
    },
  };
}
