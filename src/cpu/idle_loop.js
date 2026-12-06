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

// Scratch buffers for analyzeMemCounterSelfLoop (1-2 SW instructions).
const scratchSwSteps = new Int32Array(2);
const scratchSwValRegs = new Uint8Array(2);
const scratchSwIsStatic = new Uint8Array(2);
const scratchSwStaticAddrs = new Uint32Array(2);
const scratchSwBases = new Uint8Array(2);
const scratchSwOffsets = new Int16Array(2);
let scratchAllLoadSteps = new Int32Array(64);
let scratchAllLoadOps = new Uint8Array(64);
let scratchAllLoadRegs = new Uint8Array(64);
let scratchAllLoadIsStatic = new Uint8Array(64);
let scratchAllLoadStaticAddrs = new Uint32Array(64);
let scratchAllLoadBases = new Uint8Array(64);
let scratchAllLoadOffsets = new Int16Array(64);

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

function ensureAllLoadCapacity(needed) {
  if (needed <= scratchAllLoadSteps.length) {
    return;
  }
  let nextCap = scratchAllLoadSteps.length;
  while (nextCap < needed) {
    nextCap *= 2;
  }
  const nextSteps = new Int32Array(nextCap);
  const nextOps = new Uint8Array(nextCap);
  const nextRegs = new Uint8Array(nextCap);
  const nextIsStatic = new Uint8Array(nextCap);
  const nextStaticAddrs = new Uint32Array(nextCap);
  const nextBases = new Uint8Array(nextCap);
  const nextOffsets = new Int16Array(nextCap);
  nextSteps.set(scratchAllLoadSteps);
  nextOps.set(scratchAllLoadOps);
  nextRegs.set(scratchAllLoadRegs);
  nextIsStatic.set(scratchAllLoadIsStatic);
  nextStaticAddrs.set(scratchAllLoadStaticAddrs);
  nextBases.set(scratchAllLoadBases);
  nextOffsets.set(scratchAllLoadOffsets);
  scratchAllLoadSteps = nextSteps;
  scratchAllLoadOps = nextOps;
  scratchAllLoadRegs = nextRegs;
  scratchAllLoadIsStatic = nextIsStatic;
  scratchAllLoadStaticAddrs = nextStaticAddrs;
  scratchAllLoadBases = nextBases;
  scratchAllLoadOffsets = nextOffsets;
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

function getWrittenReg(w) {
  if (w === 0) {
    return 0;
  }
  const op = simpleOp(w);
  if (op === OP_SPECIAL) {
    const fn = specialOp(w);
    if (fn === SPECIAL_JALR || PURE_SHIFT_SA_OPS.has(fn) || PURE_TWO_REG_SPECIAL_OPS.has(fn)) {
      return rd(w);
    }
    return 0;
  }
  if (op === OP_REGIMM) {
    const sub = regImmOp(w);
    if (sub === REGIMM_BLTZAL || sub === REGIMM_BGEZAL ||
        sub === REGIMM_BLTZALL || sub === REGIMM_BGEZALL) {
      return cpu0reg.RA;
    }
    return 0;
  }
  if (op === OP_JAL) {
    return cpu0reg.RA;
  }
  if (op === OP_LUI || PURE_IMM_ALU_OPS.has(op) || PURE_FULL_LOAD_OPS.has(op)) {
    return rt(w);
  }
  return 0;
}

function isRegWrittenInRange(traceSteps, reg, startStep, endStep) {
  if (reg === 0) {
    return false;
  }
  for (let i = startStep; i <= endStep; i++) {
    if (getWrittenReg(traceSteps[i].instruction >>> 0) === reg) {
      return true;
    }
  }
  return false;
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
  const phys = u & 0x1fffffff;
  return phys + (is64Bit ? 8 : 4) <= 0x00800000;
}

function sameAddrExpr(aIsStatic, aStaticAddr, aBase, aOff, bIsStatic, bStaticAddr, bBase, bOff) {
  if (aIsStatic !== bIsStatic) {
    return false;
  }
  return aIsStatic
    ? aStaticAddr === bStaticAddr
    : (aBase === bBase && aOff === bOff);
}

function isAddrPlus4(hiIsStatic, hiStaticAddr, hiBase, hiOff, loIsStatic, loStaticAddr, loBase, loOff) {
  if (hiIsStatic !== loIsStatic) {
    return false;
  }
  return hiIsStatic
    ? (((hiStaticAddr + 4) >>> 0) === loStaticAddr)
    : (hiBase === loBase && (hiOff + 4) === loOff);
}

// Verifies via a 2-pass taint walk across the loop back-edge that no branch,
// memory address, or unrelated ALU instruction ever reads a register derived
// from the in-memory counter.
function verifyCounterNonInterference(
  traceSteps,
  initialTaint,
  taintDefStepsMask,
  allowedStepA, allowedRegA,
  allowedStepB, allowedRegB,
  allowedStepC, allowedRegC1, allowedRegC2,
  allowedStepD, allowedRegD1, allowedRegD2,
  allowedStepE, allowedRegE,
) {
  const totalOps = traceSteps.length;
  let taint = initialTaint;

  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < totalOps; i++) {
      const w = traceSteps[i].instruction >>> 0;
      if (w === 0) {
        continue;
      }
      const op = simpleOp(w);
      let r1 = 0;
      let r2 = 0;
      let dst = 0;
      let checkR1 = true;
      let checkR2 = true;

      if (op === OP_SPECIAL) {
        const fn = specialOp(w);
        if (fn === SPECIAL_SYNC) {
          continue;
        } else if (fn === SPECIAL_JR) {
          r1 = rs(w);
        } else if (fn === SPECIAL_JALR) {
          r1 = rs(w);
          dst = rd(w);
        } else if (PURE_SHIFT_SA_OPS.has(fn)) {
          r1 = rt(w);
          dst = rd(w);
        } else {
          r1 = rs(w);
          r2 = rt(w);
          dst = rd(w);
        }
      } else if (op === OP_REGIMM) {
        r1 = rs(w);
        const sub = regImmOp(w);
        if (sub === REGIMM_BLTZAL || sub === REGIMM_BGEZAL ||
            sub === REGIMM_BLTZALL || sub === REGIMM_BGEZALL) {
          dst = cpu0reg.RA;
        }
      } else if (op === OP_JAL) {
        dst = cpu0reg.RA;
      } else if (op === OP_BEQ || op === OP_BNE || op === OP_BEQL || op === OP_BNEL) {
        r1 = rs(w);
        r2 = rt(w);
      } else if (op === OP_BLEZ || op === OP_BGTZ || op === OP_BLEZL || op === OP_BGTZL) {
        r1 = rs(w);
      } else if (op === OP_LUI) {
        dst = rt(w);
      } else if (PURE_IMM_ALU_OPS.has(op)) {
        r1 = rs(w);
        dst = rt(w);
      } else if (PURE_FULL_LOAD_OPS.has(op)) {
        r1 = base(w);
        dst = rt(w);
      } else if (op === OP_SW) {
        r1 = base(w); // Address base is NEVER allowed to be counter-tainted.
        r2 = rt(w);
      }

      if (i === allowedStepA && r1 === allowedRegA) {
        checkR1 = false;
      }
      if (i === allowedStepB && r2 === allowedRegB) {
        checkR2 = false;
      }
      if (i === allowedStepC) {
        if (r1 === allowedRegC1 || r1 === allowedRegC2) {
          checkR1 = false;
        }
        if (r2 === allowedRegC1 || r2 === allowedRegC2) {
          checkR2 = false;
        }
      }
      if (i === allowedStepD) {
        if (r1 === allowedRegD1 || r1 === allowedRegD2) {
          checkR1 = false;
        }
        if (r2 === allowedRegD1 || r2 === allowedRegD2) {
          checkR2 = false;
        }
      }
      if (i === allowedStepE && r2 === allowedRegE) {
        checkR2 = false;
      }

      if (checkR1 && r1 !== 0 && (taint & (1 << r1)) !== 0) {
        return false;
      }
      if (checkR2 && r2 !== 0 && (taint & (1 << r2)) !== 0) {
        return false;
      }

      if (dst !== 0) {
        if ((taintDefStepsMask & (1 << i)) !== 0) {
          taint |= 1 << dst;
        } else {
          taint &= ~(1 << dst);
        }
      }
    }
  }
  return true;
}

function analyzeMemCounterSelfLoop(traceSteps, swCount, skipAfterIterations) {
  const totalOps = traceSteps.length;
  // Bitmask over step indices is 32-bit; counter loops are small (<= 16 non-NOP ops).
  if (totalOps > 31) {
    return null;
  }

  const writtenMask = scratchState.writtenMask;
  scratchStaticVals[0] = 0;
  let staticMask = 1;
  let swIdx = 0;
  let loadCount = 0;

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
      const isStatic = (staticMask & (1 << b)) !== 0 ? 1 : 0;
      ensureAllLoadCapacity(loadCount + 1);
      scratchAllLoadSteps[loadCount] = i;
      scratchAllLoadOps[loadCount] = op;
      scratchAllLoadRegs[loadCount] = t;
      scratchAllLoadIsStatic[loadCount] = isStatic;
      scratchAllLoadStaticAddrs[loadCount] = isStatic ? ((scratchStaticVals[b] + off) >>> 0) : 0;
      scratchAllLoadBases[loadCount] = b;
      scratchAllLoadOffsets[loadCount] = off;
      loadCount++;
      if (t !== 0) {
        staticMask &= ~(1 << t);
      }
    } else if (op === OP_SW) {
      const b = base(w);
      const valReg = rt(w);
      const off = imms(w);
      if (valReg === 0) {
        return null;
      }
      const isStatic = (staticMask & (1 << b)) !== 0 ? 1 : 0;
      if (!isStatic && (writtenMask & (1 << b)) !== 0) {
        return null;
      }
      scratchSwSteps[swIdx] = i;
      scratchSwValRegs[swIdx] = valReg;
      scratchSwIsStatic[swIdx] = isStatic;
      scratchSwStaticAddrs[swIdx] = isStatic ? ((scratchStaticVals[b] + off) >>> 0) : 0;
      scratchSwBases[swIdx] = b;
      scratchSwOffsets[swIdx] = off;
      swIdx++;
    } else {
      const dst = getWrittenReg(w);
      if (dst !== 0) {
        staticMask &= ~(1 << dst);
      }
    }
  }

  let is64Bit = false;
  let counterIsStatic;
  let counterStaticAddr;
  let counterBaseReg;
  let counterOffset;
  let delta = 0;
  let carriedStoreReg = 0;
  let counterLoadIdxA;
  let counterLoadIdxB = -1;

  if (swCount === 1) {
    const swStep = scratchSwSteps[0];
    const storeReg = scratchSwValRegs[0];
    const swStatic = scratchSwIsStatic[0];
    const swStaticAddr = scratchSwStaticAddrs[0];
    const swBase = scratchSwBases[0];
    const swOff = scratchSwOffsets[0];
    if (swStatic && !isStaticRDRAMWordAddr(swStaticAddr, false)) {
      return null;
    }

    // Find the unique LW loading from the exact same counter address.
    let lwIdx = -1;
    for (let i = 0; i < loadCount; i++) {
      if (sameAddrExpr(
        scratchAllLoadIsStatic[i], scratchAllLoadStaticAddrs[i], scratchAllLoadBases[i], scratchAllLoadOffsets[i],
        swStatic, swStaticAddr, swBase, swOff,
      )) {
        if (scratchAllLoadOps[i] !== OP_LW || lwIdx !== -1) {
          return null;
        }
        lwIdx = i;
      }
    }
    if (lwIdx === -1) {
      return null;
    }
    const lwStep = scratchAllLoadSteps[lwIdx];
    const loadReg = scratchAllLoadRegs[lwIdx];
    if (loadReg === 0) {
      return null;
    }

    // Match ADDIU storeReg = loadReg + delta in normal (lw < add < sw) or
    // rotated (sw < lw < add) order.
    let addStep = -1;
    if (lwStep < swStep) {
      for (let i = lwStep + 1; i < swStep; i++) {
        const w = traceSteps[i].instruction >>> 0;
        if (simpleOp(w) === OP_ADDIU && rt(w) === storeReg && rs(w) === loadReg) {
          addStep = i;
          delta = imms(w);
          break;
        }
      }
      if (addStep === -1 || delta === 0) {
        return null;
      }
      if (isRegWrittenInRange(traceSteps, loadReg, lwStep + 1, addStep - 1) ||
          isRegWrittenInRange(traceSteps, storeReg, addStep + 1, swStep - 1)) {
        return null;
      }
    } else {
      for (let i = lwStep + 1; i < totalOps; i++) {
        const w = traceSteps[i].instruction >>> 0;
        if (simpleOp(w) === OP_ADDIU && rt(w) === storeReg && rs(w) === loadReg) {
          addStep = i;
          delta = imms(w);
          break;
        }
      }
      if (addStep === -1 || delta === 0) {
        return null;
      }
      if (isRegWrittenInRange(traceSteps, storeReg, 0, swStep - 1) ||
          isRegWrittenInRange(traceSteps, loadReg, lwStep + 1, addStep - 1) ||
          isRegWrittenInRange(traceSteps, storeReg, addStep + 1, totalOps - 1)) {
        return null;
      }
      carriedStoreReg = storeReg;
    }

    const defMask = (1 << lwStep) | (1 << addStep);
    const initialTaint = carriedStoreReg !== 0 ? (1 << carriedStoreReg) : 0;
    if (!verifyCounterNonInterference(
      traceSteps, initialTaint, defMask,
      addStep, loadReg,
      swStep, storeReg,
      -1, 0, 0,
      -1, 0, 0,
      -1, 0,
    )) {
      return null;
    }

    counterIsStatic = swStatic === 1;
    counterStaticAddr = swStaticAddr;
    counterBaseReg = swBase;
    counterOffset = swOff;
    counterLoadIdxA = lwIdx;
  } else {
    // 64-bit big-endian RDRAM counter (2 SWs to [addrHi] and [addrHi + 4]).
    let hiSw;
    let loSw;
    if (isAddrPlus4(
      scratchSwIsStatic[0], scratchSwStaticAddrs[0], scratchSwBases[0], scratchSwOffsets[0],
      scratchSwIsStatic[1], scratchSwStaticAddrs[1], scratchSwBases[1], scratchSwOffsets[1],
    )) {
      hiSw = 0;
      loSw = 1;
    } else if (isAddrPlus4(
      scratchSwIsStatic[1], scratchSwStaticAddrs[1], scratchSwBases[1], scratchSwOffsets[1],
      scratchSwIsStatic[0], scratchSwStaticAddrs[0], scratchSwBases[0], scratchSwOffsets[0],
    )) {
      hiSw = 1;
      loSw = 0;
    } else {
      return null;
    }

    const swHiStep = scratchSwSteps[hiSw];
    const swLoStep = scratchSwSteps[loSw];
    const newHiReg = scratchSwValRegs[hiSw];
    const newLoReg = scratchSwValRegs[loSw];
    const hiStatic = scratchSwIsStatic[hiSw];
    const hiStaticAddr = scratchSwStaticAddrs[hiSw];
    const hiBase = scratchSwBases[hiSw];
    const hiOff = scratchSwOffsets[hiSw];
    const loStatic = scratchSwIsStatic[loSw];
    const loStaticAddr = scratchSwStaticAddrs[loSw];
    const loBase = scratchSwBases[loSw];
    const loOff = scratchSwOffsets[loSw];

    if (hiStatic && !isStaticRDRAMWordAddr(hiStaticAddr, true)) {
      return null;
    }

    let lwHiIdx = -1;
    let lwLoIdx = -1;
    for (let i = 0; i < loadCount; i++) {
      if (sameAddrExpr(
        scratchAllLoadIsStatic[i], scratchAllLoadStaticAddrs[i], scratchAllLoadBases[i], scratchAllLoadOffsets[i],
        hiStatic, hiStaticAddr, hiBase, hiOff,
      )) {
        if (scratchAllLoadOps[i] !== OP_LW || lwHiIdx !== -1) {
          return null;
        }
        lwHiIdx = i;
      } else if (sameAddrExpr(
        scratchAllLoadIsStatic[i], scratchAllLoadStaticAddrs[i], scratchAllLoadBases[i], scratchAllLoadOffsets[i],
        loStatic, loStaticAddr, loBase, loOff,
      )) {
        if (scratchAllLoadOps[i] !== OP_LW || lwLoIdx !== -1) {
          return null;
        }
        lwLoIdx = i;
      }
    }
    if (lwHiIdx === -1 || lwLoIdx === -1) {
      return null;
    }

    const lwHiStep = scratchAllLoadSteps[lwHiIdx];
    const lwLoStep = scratchAllLoadSteps[lwLoIdx];
    const hiReg = scratchAllLoadRegs[lwHiIdx];
    const loReg = scratchAllLoadRegs[lwLoIdx];
    if (hiReg === 0 || loReg === 0 || lwHiStep >= swHiStep || lwLoStep >= swLoStep) {
      return null;
    }

    // 1. ADDIU newLoReg = loReg + delta (positive 16-bit delta).
    let addLoStep = -1;
    for (let i = lwLoStep + 1; i < swLoStep; i++) {
      const w = traceSteps[i].instruction >>> 0;
      if (simpleOp(w) === OP_ADDIU && rt(w) === newLoReg && rs(w) === loReg) {
        const d = imms(w);
        if (d > 0) {
          addLoStep = i;
          delta = d;
          break;
        }
      }
    }
    if (addLoStep === -1) {
      return null;
    }
    if (isRegWrittenInRange(traceSteps, loReg, lwLoStep + 1, addLoStep - 1) ||
        isRegWrittenInRange(traceSteps, newLoReg, addLoStep + 1, swLoStep - 1)) {
      return null;
    }

    // 2. Carry: SLTIU carryReg = (newLoReg < delta) or SLTU carryReg = (newLoReg < loReg).
    let carryStep = -1;
    let carryReg = 0;
    let carryUsesLo = false;
    for (let i = addLoStep + 1; i < swHiStep; i++) {
      const w = traceSteps[i].instruction >>> 0;
      const op = simpleOp(w);
      if (op === OP_SLTIU && rs(w) === newLoReg && imm(w) === delta && rt(w) !== 0) {
        carryStep = i;
        carryReg = rt(w);
        break;
      }
      if (op === OP_SPECIAL && specialOp(w) === SPECIAL_SLTU &&
          rs(w) === newLoReg && rt(w) === loReg && rd(w) !== 0 && newLoReg !== loReg) {
        carryStep = i;
        carryReg = rd(w);
        carryUsesLo = true;
        break;
      }
    }
    if (carryStep === -1) {
      return null;
    }
    if (isRegWrittenInRange(traceSteps, newLoReg, addLoStep + 1, carryStep - 1) ||
        (carryUsesLo && isRegWrittenInRange(traceSteps, loReg, lwLoStep + 1, carryStep - 1))) {
      return null;
    }

    // 3. High word increment: ADDU newHiReg = hiReg + carryReg (either operand order).
    let addHiStep = -1;
    const addHiStart = Math.max(lwHiStep, carryStep) + 1;
    for (let i = addHiStart; i < swHiStep; i++) {
      const w = traceSteps[i].instruction >>> 0;
      if (simpleOp(w) === OP_SPECIAL && specialOp(w) === SPECIAL_ADDU && rd(w) === newHiReg) {
        const s = rs(w);
        const t = rt(w);
        if ((s === hiReg && t === carryReg) || (s === carryReg && t === hiReg)) {
          addHiStep = i;
          break;
        }
      }
    }
    if (addHiStep === -1) {
      return null;
    }
    if (isRegWrittenInRange(traceSteps, hiReg, lwHiStep + 1, addHiStep - 1) ||
        isRegWrittenInRange(traceSteps, carryReg, carryStep + 1, addHiStep - 1) ||
        isRegWrittenInRange(traceSteps, newHiReg, addHiStep + 1, swHiStep - 1)) {
      return null;
    }

    const defMask = (1 << lwHiStep) | (1 << lwLoStep) | (1 << addLoStep) | (1 << carryStep) | (1 << addHiStep);
    if (!verifyCounterNonInterference(
      traceSteps, 0, defMask,
      addLoStep, loReg,
      swLoStep, newLoReg,
      carryStep, newLoReg, carryUsesLo ? loReg : 0,
      addHiStep, hiReg, carryReg,
      swHiStep, newHiReg,
    )) {
      return null;
    }

    is64Bit = true;
    counterIsStatic = hiStatic === 1;
    counterStaticAddr = hiStaticAddr;
    counterBaseReg = hiBase;
    counterOffset = hiOff;
    counterLoadIdxA = lwHiIdx;
    counterLoadIdxB = lwLoIdx;
  }

  // Validate all non-counter loads: each must be safe and disjoint from the counter.
  const counterSize = is64Bit ? 8 : 4;
  const counterPhys = counterIsStatic ? (counterStaticAddr & 0x1fffffff) : -1;
  let aliasChecks = EMPTY_ALIAS_CHECKS;
  for (let i = 0; i < loadCount; i++) {
    if (i === counterLoadIdxA || i === counterLoadIdxB) {
      continue;
    }
    const loadSize = loadOpSize(scratchAllLoadOps[i]);
    const loadIsStatic = scratchAllLoadIsStatic[i] === 1;
    if (loadIsStatic) {
      const loadAddr = scratchAllLoadStaticAddrs[i];
      if (!isIdlePollSafeAddress(loadAddr)) {
        return null;
      }
      if (counterIsStatic) {
        const u = loadAddr >>> 0;
        if (((u & 0xc0000000) >>> 0) === 0x80000000) {
          const loadPhys = u & 0x1fffffff;
          if (loadPhys < 0x00800000 && loadPhys + loadSize > counterPhys && loadPhys < counterPhys + counterSize) {
            return null;
          }
        } else {
          // TLB-mapped static VA could alias physical counter; verify at runtime.
          if (aliasChecks === EMPTY_ALIAS_CHECKS) {
            aliasChecks = [];
          }
          aliasChecks.push({ isStatic: true, staticAddr: loadAddr, baseReg: 0, offset: 0, size: loadSize });
        }
      } else {
        if (aliasChecks === EMPTY_ALIAS_CHECKS) {
          aliasChecks = [];
        }
        aliasChecks.push({ isStatic: true, staticAddr: loadAddr, baseReg: 0, offset: 0, size: loadSize });
      }
    } else {
      const stepIdx = scratchAllLoadSteps[i];
      const b = scratchAllLoadBases[i];
      const off = scratchAllLoadOffsets[i];
      const writtenAtOrBefore = scratchFirstWriteStep[b] !== -1 && scratchFirstWriteStep[b] <= stepIdx;
      const writtenAtOrAfter = scratchLastWriteStep[b] >= stepIdx;
      if (writtenAtOrBefore && writtenAtOrAfter) {
        return null;
      }
      if (aliasChecks === EMPTY_ALIAS_CHECKS) {
        aliasChecks = [];
      }
      let dup = false;
      for (let j = 0; j < aliasChecks.length; j++) {
        const ex = aliasChecks[j];
        if (!ex.isStatic && ex.baseReg === b && ex.offset === off) {
          if (loadSize > ex.size) {
            ex.size = loadSize;
          }
          dup = true;
          break;
        }
      }
      if (!dup) {
        aliasChecks.push({ isStatic: false, staticAddr: 0, baseReg: b, offset: off, size: loadSize });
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
      isStatic: counterIsStatic,
      staticAddr: counterStaticAddr,
      baseReg: counterBaseReg,
      offset: counterOffset,
      delta,
      carriedStoreReg,
      aliasChecks,
    },
  };
}
