/*global n64js*/

import { assert } from '../assert.js';
import * as cpu0reg from './cpu0reg.js';
import { applyCompatibilityHacks, getCompatibilityHacks } from '../compatibility.js';
import { OP_JAL, simpleOp, regImmOp, specialOp, copOp, copFmtFuncOp, fd, fs, ft, offset, sa, rd, rt, rs, tlbop, imm, imms, base, jumpAddress } from './decode.js';
import { cop0ControlRegisterNames } from './disassemble.js';
import { EmulatedException } from './emulated_exception.js';
import { EventQueue } from '../event_queue.js';
import { toString8, toString32, toString64 } from '../format.js';
import * as logger from '../logger.js';
import * as memaccess from '../memory/memaccess.js';
import { kAccurateCountUpdating, kSpeedHackEnabled } from '../options.js';
import { performanceProfile } from '../debug/performance_profile.js';
import { ignoreCacheOp, instructionBailsOut } from './instruction_classifier.js';
import { classifyCounterDelaySlot, isIdlePollSafeAddress } from './idle_loop.js';
import { FragmentContext, compileTraceSteps } from './recompiler.js';
import { rsp } from '../rsp/rsp.js';

window.n64js = window.n64js || {};

// Expose the cpu state
export let cpu0;
export let cpu1;
export let cpu2;

export function initCPU(hardware) {
  cpu0 = hardware.cpu0;
  cpu1 = hardware.cpu1;
  cpu2 = hardware.cpu2;
  memaccess.reset(hardware, cpu0);

  // TODO: just use the exported value.
  n64js.cpu0 = cpu0;
}

const kDebugTLB = false;
const kTLBCacheSize = 1024; // Must be a power of two.

function tlbCacheSlot(page) {
  // Fold bits 15:14 of the 4 KiB page number (address bits 27:26) into the
  // top of the 10-bit slot index so 16 MiB-aligned segments such as
  // GoldenEye's 0x70000000 and 0x7f000000 do not alias the same low slots.
  return (page ^ (page >>> 6)) & (kTLBCacheSize - 1);
}

const kFragmentLengthLimit = 250;
// Minimum instructions compiled before a non-self-loop taken backward branch
// (c.pc <= entryPC) is allowed to end the fragment. A value of 3 lets a 2-op
// entry branch stub (branch + delay slot) trace through into its target basic
// block while still stopping preheader traces at the first inner-loop back-edge.
const kMinOpsBeforeBranchStop = 3;
// Minimum instructions compiled before a taken forward branch (c.pc > entryPC)
// is allowed to end the fragment. Using a higher threshold than backward
// branches lets short if/else diamonds inside loops trace through to the loop
// latch and back-edge instead of shattering the loop before its back-edge, while
// still keeping non-loop traces small enough for JS JIT helper inlining.
const kMinOpsBeforeForwardBranchStop = 9;
// Maximum instructions in a self-looping fragment body that will be wrapped in
// an internal do-while loop. Allowing up to 16 non-NOP ops (and up to 48 total
// ops for NOP-padded loops such as IPL3's PI_STATUS poll) covers multi-branch
// inner loops while staying within the JS JIT's inlining budget.
const kMaxSelfLoopBodyOps = 16;
const kMaxSelfLoopTotalOps = 48;

const UT_VEC          = 0x80000000;
const XUT_VEC         = 0x80000080;
const ECC_VEC         = 0x80000100;
const E_VEC           = 0x80000180;

export const SR_IE           = 0x00000001;
export const SR_EXL          = 0x00000002;
export const SR_ERL          = 0x00000004;
export const SR_KSU_KER      = 0x00000000;
export const SR_KSU_SUP      = 0x00000008;
export const SR_KSU_USR      = 0x00000010;
export const SR_KSU_MASK     = 0x00000018;
export const SR_UX           = 0x00000020;
export const SR_SX           = 0x00000040;
export const SR_KX           = 0x00000080;

const SR_IBIT1        = 0x00000100;
const SR_IBIT2        = 0x00000200;
const SR_IBIT3        = 0x00000400;
const SR_IBIT4        = 0x00000800;
const SR_IBIT5        = 0x00001000;
const SR_IBIT6        = 0x00002000;
const SR_IBIT7        = 0x00004000;
const SR_IBIT8        = 0x00008000;

const SR_IMASK0       = 0x0000ff00;
const SR_IMASK1       = 0x0000fe00;
const SR_IMASK2       = 0x0000fc00;
const SR_IMASK3       = 0x0000f800;
const SR_IMASK4       = 0x0000f000;
const SR_IMASK5       = 0x0000e000;
const SR_IMASK6       = 0x0000c000;
const SR_IMASK7       = 0x00008000;
const SR_IMASK8       = 0x00000000;
const SR_IMASK        = 0x0000ff00;

const SR_DE           = 0x00010000;
const SR_CE           = 0x00020000;
const SR_CH           = 0x00040000;
const SR_SR           = 0x00100000;
const SR_TS           = 0x00200000;
const SR_BEV          = 0x00400000;
const SR_ITS          = 0x01000000;
const SR_RE           = 0x02000000;
const SR_FR           = 0x04000000;
const SR_RP           = 0x08000000;
const SR_CU0          = 0x10000000;
const SR_CU1          = 0x20000000;
const SR_CU2          = 0x40000000;
const SR_CU3          = 0x80000000;

const SR_CUMASK       = 0xf0000000;
const SR_CUSHIFT      = 28;

// Only bit 19 is unwritable.
const statusWritableBits = 0xfff7_ffff;

// Flipping bit 31 translates KSEG0 RAM (0x8000_0000..0x807f_ffff) to a signed
// Int32 physical offset (0..0x7f_ffff) without Double arithmetic.
const kKseg0SignBit = -0x8000_0000;
const kKseg0AlignedWordMask = ~0x007f_fffc;

const CAUSE_BD        = 0x80000000;
const CAUSE_CEMASK    = 0x30000000;
const CAUSE_CESHIFT   = 28;

const CAUSE_SW1       = 0x00000100;
const CAUSE_SW2       = 0x00000200;
const CAUSE_IP3       = 0x00000400;
const CAUSE_IP4       = 0x00000800;
const CAUSE_IP5       = 0x00001000;
const CAUSE_IP6       = 0x00002000;
const CAUSE_IP7       = 0x00004000;
const CAUSE_IP8       = 0x00008000;

const CAUSE_IPMASK    = 0x0000FF00;
const CAUSE_IPSHIFT   = 8;

const CAUSE_EXCMASK   = 0x0000007C;

// Only the software interrupt values are writeable.
const causeWritableBits = BigInt(CAUSE_SW1 | CAUSE_SW2);

const FPCSR_RM_RN     = 0x00000000;
const FPCSR_RM_RZ     = 0x00000001;
const FPCSR_RM_RP     = 0x00000002;
const FPCSR_RM_RM     = 0x00000003;

const FPCSR_C         = 0x00800000;
const FPCSR_FS        = 0x01000000;

// TODO: rename PID -> ASID
const TLBHI_RMASK = 0xc000000000000000n;
const TLBHI_RSHIFT = 62n;
const TLBHI_VPN2MASK = 0x000000ffffffe000n;
const TLBHI_VPN2SHIFT = 13n;
const TLBHI_PIDMASK32 = 0xff;
const TLBHI_PIDMASK = BigInt(TLBHI_PIDMASK32);

const entryHiWritableBits = 0xc00000ffffffe0ffn;

const TLBLO_PFNMASK     = 0x3fffffc0; // This looks incorrect should be 0x03ff_ffc0
const TLBLO_PFNSHIFT    = 6;
const TLBLO_CACHMASK    = 0x38;
const TLBLO_CACHSHIFT   = 3;
const TLBLO_UNCACHED    = 0x10;
const TLBLO_NONCOHRNT   = 0x18;
const TLBLO_EXLWR       = 0x28;
const TLBLO_D           = 0x4;
const TLBLO_V           = 0x2;
const TLBLO_G           = 0x1;

const entryLoWritableBits = 0x3fffffffn;

const TLBINX_PROBE      = 0x80000000;
const TLBINX_INXMASK    = 0x3f;
const TLBINX_INXSHIFT   = 0;

const indexWritableBits = 0x8000003fn;

const TLBRAND_RANDMASK  = 0x3f;
const TLBRAND_RANDSHIFT = 0;

const TLBWIRED_WIREDMASK  = 0x3f;

const wiredWritableBits = 0x3fn;

const TLBCTXT_BASEMASK  = 0xff800000;
const TLBCTXT_BASESHIFT = 23;
const TLBCTXT_BASEBITS  = 9;

const TLBCTXT_VPNMASK   = 0x7ffff0;
const TLBCTXT_VPNSHIFT  = 4;

const contextWriteableBits = ~0x7fffffn;

const xContextBadVPN2Mask = 0x7fff_fff0n;
const xContextBadVPN2Shift = 4n;
const xContextRMask = 0x1_8000_0000n;
const xContextRShift = 31n;

const xContextWritableBits = 0xfffffffe_00000000n;

const TLBPGMASK_4K      = 0x00000000;
const TLBPGMASK_16K     = 0x00006000;
const TLBPGMASK_64K     = 0x0001e000;
const TLBPGMASK_256K    = 0x0007e000;
const TLBPGMASK_1M      = 0x001fe000;
const TLBPGMASK_4M      = 0x007fe000;
const TLBPGMASK_16M     = 0x01ffe000;

const pageMaskLowBits = 0x00001fff;
const pageMaskWritableBits = 0x01ffe000n;
const configWritableBits = 0x0f00800fn;
const llAddrWritableBits = 0xffffffffn;
const eccWritableBits = 0xffn

const kStuffToDoHalt            = 1<<0;
const kStuffToDoCheckInterrupts = 1<<1;
const kStuffToDoBreakout        = 1<<2;

const kEventCompare = 'Compare';
const kEventRunForCycles = 'Run For Cycles';

// Reusable scratch record for classifyCounterDelaySlot in speedHack().
const speedHackDelayInfo = { kind: '', reg: 0, delta: 0 };

// TODO: figure out what masking and shifting constants this should use.
function getAddress32VPN2(address) { return (address >>> 13); }
function getAddress64VPN2(address) { return (address & TLBHI_VPN2MASK) >> TLBHI_VPN2SHIFT; }
function getAddress64R(address) { return (address & TLBHI_RMASK) >> TLBHI_RSHIFT; }

const s32SignBit = 0x8000_0000;
const s64SignBit = 0x8000_0000_0000_0000n;

const u32Max = 0xffff_ffff;
const u64Max = 0xffff_ffff_ffff_ffffn;

const u32MaxBigInt = 0xffff_ffffn;

// See https://grack.com/blog/2022/12/20/deriving-a-bit-twiddling-hack/.
function s32CheckAddOverflow(a, b, c) {
  return (~(a ^ b) & (c ^ a) & s32SignBit) != 0;
}

function s32CheckSubOverflow(a, b, c) {
  return ((a ^ b) & (c ^ a) & s32SignBit) != 0;
}

function s64CheckAddOverflow(a, b, c) {
  return (~(a ^ b) & (c ^ a) & s64SignBit) != 0n;
}

function s64CheckSubOverflow(a, b, c) {
  return ((a ^ b) & (c ^ a) & s64SignBit) != 0n;
}

n64js.s32CheckAddOverflow = s32CheckAddOverflow;
n64js.s32CheckSubOverflow = s32CheckSubOverflow;
n64js.s64CheckAddOverflow = s64CheckAddOverflow;
n64js.s64CheckSubOverflow = s64CheckSubOverflow;


class TLBEntry {
  constructor(cpu) {
    this.cpu = cpu;
    // TLB state (as configured by application).
    this.pagemask = 0;
    this.hi = 0n;
    this.pfne = 0;
    this.pfno = 0;
    this.global = 0;

    // Derived state (cached for performance).
    this.offsetMask = 0;
    this.vpnmask64 = TLBHI_VPN2MASK;

    this.vpn2bits = 0n;
    this.vpnMask32 = 0;
    this.vpnBits32 = 0;
    this.matches32Bit = false;
    this.asid = 0;
    this.physEven = 0;
    this.physOdd = 0;
    this.checkbit = 0;
  }

  /**
   * 
   * @param {number} index 
   * @param {number} pagemask 
   * @param {bigint} hi 
   * @param {number} entrylo0 
   * @param {number} entrylo1 
   */
  update(index, pagemask, hi, entrylo0, entrylo1) {
    const oldPagemask = this.pagemask;
    const oldMatches32Bit = this.matches32Bit;
    const oldVpnBits32 = this.vpnBits32;
    if (kDebugTLB) {
      logger.log(`TLB update: index=${index}, pagemask=${toString32(pagemask)}, entryhi=${toString64(hi)}, entrylo0=${toString32(entrylo0)}, entrylo1=${toString32(entrylo1)}`);
      logger.log(`       ${pageMaskName(pagemask)} Pagesize`);
    }

    const global = entrylo0 & entrylo1 & TLBLO_G;

    this.pagemask = canonicalisePageMask(pagemask);
    this.hi = hi;
    this.pfne = (entrylo0 & ~TLBLO_G) | global;
    this.pfno = (entrylo1 & ~TLBLO_G) | global;
    this.global = global;

    this.offsetMask = (this.pagemask | pageMaskLowBits) >>> 1;

    // VPN mask is shrunk depending on the page size (larger page -> smaller VPN).
    this.vpnmask64 = TLBHI_VPN2MASK & BigInt(~this.pagemask);
    this.vpn2bits = hi & this.vpnmask64;

    // Memory handlers pass sign-extended 32-bit addresses. Precompute an
    // equivalent integer comparison, retaining bits 39:32: a zero-extended
    // high VPN must not alias a negative 32-bit pointer. Keep the full-width
    // fields for TLB probe/read and future 64-bit effective addresses.
    this.vpnMask32 = Number(BigInt.asIntN(32, this.vpnmask64));
    this.vpnBits32 = Number(BigInt.asIntN(32, this.vpn2bits));
    this.matches32Bit = (BigInt(this.vpnBits32) & this.vpnmask64) === this.vpn2bits;
    this.asid = Number(hi & TLBHI_PIDMASK);

    this.physEven = (this.pfne << 6) & ~this.offsetMask;
    this.physOdd = (this.pfno << 6) & ~this.offsetMask;

    this.checkbit = pageMaskCheckbit(this.pagemask);

    // Modifying one TLB entry can only change the first-match outcome for
    // virtual pages matched by the old or new state of this entry. When both
    // states use 4 KiB sub-pages, invalidate only those two 4 KiB page pairs
    // so frequent TLBWR refills (e.g. GoldenEye 0x7f0xxxxx) do not flush the
    // entire cache.
    if (oldPagemask === TLBPGMASK_4K && this.pagemask === TLBPGMASK_4K) {
      if (oldMatches32Bit) {
        this.cpu.invalidateTLBPagePair(oldVpnBits32 >>> 12);
      }
      if (this.matches32Bit) {
        this.cpu.invalidateTLBPagePair(this.vpnBits32 >>> 12);
      }
    } else {
      this.cpu.invalidateTLBCache();
    }
  }
}

const pageMaskNames = new Map([
  [TLBPGMASK_4K, '4k'],
  [TLBPGMASK_16K, '16k'],
  [TLBPGMASK_64K, '64k'],
  [TLBPGMASK_256K, '256k'],
  [TLBPGMASK_1M, '1M'],
  [TLBPGMASK_4M, '4M'],
  [TLBPGMASK_16M, '16M'],
]);

function pageMaskBits(pageMask) {
  return (pageMask >> 13) & 0xfff;
}

/**
 * Returns the pagemask as canonicalised by the VR4300 (i.e. the value
 * that's read back via TLBR).
 * @param {number} pageMask 
 * @returns 
 */
function canonicalisePageMask(pageMask) {
  const bits = pageMaskBits(pageMask);
  // Each pair of bits is considered separately.
  // If the upper (odd) bit is set then both bits are set in result.
  const oddBits = bits & 0b1010_1010_1010;
  const r = oddBits | (oddBits >> 1);
  return r << 13;
}

function pageMaskCheckbit(pageMask) {
  const bits = pageMaskBits(pageMask);
  if (bits & 0b1000_0000_0000) {
    return 1 << 24;
  }
  if (bits & 0b0010_0000_0000) {
    return 1 << 22;
  }
  if (bits & 0b0000_1000_0000) {
    return 1 << 20;
  }
  if (bits & 0b0000_0010_0000) {
    return 1 << 18;
  }
  if (bits & 0b0000_0000_1000) {
    return 1 << 16;
  }
  if (bits & 0b0000_0000_0010) {
    return 1 << 14;
  }
  return 1 << 12;
}

function pageMaskName(pageMask) {
  const name = pageMaskNames.get(pageMask);
  if (name) {
    return name;
  }
  const bits = pageMaskBits(pageMask);
  return `Unknown(${bits.toString(2)})`;
}

// Wrap a PC/branch target to unsigned 32-bit only when it crosses 0 or 2^32.
// Unconditional `>>> 0` overflows signed Int32 for every KSEG0 PC (>= 0x80000000),
// causing JIT OSR/boxing overhead in the interpreter and unfused branch paths.
function wrapPC(pc) {
  return (pc < 0 || pc >= 0x100000000) ? (pc >>> 0) : pc;
}

export class CPU0 {
  constructor(hardware) {
    this.hardware = hardware;
    this.opsExecuted = 0; // Approximate...
    this.randomSource = Math.random;

    this.ramDV = hardware.cachedMemDevice.mem.dataView;

    const gprMem = new ArrayBuffer(32 * 8);
    this.gprU32 = new Uint32Array(gprMem);
    this.gprS32 = new Int32Array(gprMem);
    this.gprU64 = new BigUint64Array(gprMem);
    this.gprS64 = new BigInt64Array(gprMem);

    const controlMem = new ArrayBuffer(32 * 8);
    this.controlRegU32 = new Uint32Array(controlMem);
    this.controlRegS32 = new Int32Array(controlMem);
    this.controlRegU64 = new BigUint64Array(controlMem);
    // This tracks the number of instructions executed.
    // Reads from the COUNT register return half this value
    // (i.e. COUNT increments by 1 for every 2 instructions executed).
    this.controlCountValue = 0;

    // Completed instructions before a potentially throwing compiled operation.
    // -1 means execution is outside a compiled fragment.
    this.fragmentOps = -1;
    this.fragmentCycles = 0; // Instructions whose Count/event updates were flushed.
    this.rspFragmentOps = 0;

    // Invalid-register reads return the last write, before masking. Keep fast
    // 32-bit writes as signed Numbers; the 64-bit path stores a BigInt.
    this.lastControlRegWrite = 0;

    this.pc = 0;
    // Null means no pending branch; virtual address zero is a valid target.
    this.delayPC = null;
    this.nextPC = 0; // Set to the next expected PC before an op executes. Ops can update this to change control flow without branch delay (e.g. likely branches, ERET)
    this.branchTarget = null; // Set to indicate a branch has been taken. Sets the delayPC for the subsequent op.

    this.llBit = 0;  // Load Linked bit.

    this.stuffToDo = 0; // used to flag r4300 to cease execution

    this.eventQueue = new EventQueue();

    const multHiMem = new ArrayBuffer(2 * 4);
    this.multHiU32 = new Uint32Array(multHiMem);
    this.multHiS32 = new Int32Array(multHiMem);
    this.multHiU64 = new BigUint64Array(multHiMem);
    this.multHiS64 = new BigInt64Array(multHiMem);

    const multLoMem = new ArrayBuffer(2 * 4);
    this.multLoU32 = new Uint32Array(multLoMem);
    this.multLoS32 = new Int32Array(multLoMem);
    this.multLoU64 = new BigUint64Array(multLoMem);
    this.multLoS64 = new BigInt64Array(multLoMem);

    // Cache first-match lookups and pre-resolved 4 KiB physical page frames at
    // the smallest supported page granularity. Larger pages still use separate
    // slots per 4 KiB, so an overlapping smaller entry cannot be hidden by a
    // cached large-page match.
    this.currentASID = 0;
    this.tlbCacheTags = new Int32Array(kTLBCacheSize);
    this.tlbCacheEntries = new Array(kTLBCacheSize).fill(null);
    this.tlbReadTags = new Int32Array(kTLBCacheSize);
    this.tlbWriteTags = new Int32Array(kTLBCacheSize);
    this.tlbPhysPages = new Int32Array(kTLBCacheSize);
    this.tlbEntries = [];
    for (let i = 0; i < 32; ++i) {
      this.tlbEntries.push(new TLBEntry(this));
    }

    // Take references to the memory handler functions so they're easily accessible from dynarec.
    // TODO: export these via a dedicated context object.
    this.loadU8fast = memaccess.loadU8fast;
    this.loadU16fast = memaccess.loadU16fast;
    this.loadU32fast = memaccess.loadU32fast;
    this.loadU64fast = memaccess.loadU64fast;

    this.loadS8fast = memaccess.loadS8fast;
    this.loadS16fast = memaccess.loadS16fast;
    this.loadS32fast = memaccess.loadS32fast;

    this.store8fast = memaccess.store8fast;
    this.store16fast = memaccess.store16fast;
    this.store32fast = memaccess.store32fast;
    this.store64fast = memaccess.store64fast;

    this.store32masked = memaccess.store32masked;
    this.store64masked = memaccess.store64masked;

    this.reset();
  }

  conditionalBranch(cond, offset, unconditional = false, allowSpeedHack = true) {
    const effectiveOffset = cond ? (offset * 4) : 4;
    this.branchTarget = wrapPC(this.pc + 4 + effectiveOffset);
    if (allowSpeedHack && kSpeedHackEnabled && cond && offset === -1 && this.fragmentOps < 0) {
      this.speedHack(unconditional);
    }
  }

  conditionalBranchLikely(cond, offset, unconditional = false, allowSpeedHack = true) {
    if (cond) {
      this.branchTarget = wrapPC(this.pc + 4 + (offset * 4));
      if (allowSpeedHack && kSpeedHackEnabled && offset === -1 && this.fragmentOps < 0) {
        this.speedHack(unconditional);
      }
    } else {
      this.nextPC = wrapPC(this.nextPC + 4);  // Skip the next instruction
    }
  }

  jump(pc) {
    //if (pc < 0) {
    //  logger.log('Oops, branching to negative address: ' + pc);
    //  throw 'Oops, branching to negative address: ' + pc;
    //}
    this.branchTarget = wrapPC(pc);
  }

  getOpsExecuted() {
    // Return the raw value (COUNT increments every 2 ops).
    return this.controlCountValue;
  }

  incrementCount(val) {
    this.controlCountValue += val;
  }

  syncFragmentCycles(opsExecuted) {
    const cycles = opsExecuted - this.fragmentCycles;
    this.fragmentOps = opsExecuted;
    this.fragmentCycles = opsExecuted;
    if (!kAccurateCountUpdating) {
      this.incrementCount(cycles);
    }
    this.eventQueue.incrementCount(cycles);
  }

  flushFragmentCycles() {
    if (this.fragmentOps > this.fragmentCycles) {
      this.syncFragmentCycles(this.fragmentOps);
    }
  }

  canContinueSelfLoop(opsExecuted, loopOps) {
    this.fragmentOps = opsExecuted;
    this.rspFragmentOps = opsExecuted;
    return opsExecuted + loopOps <= this.fragmentCycles + this.eventQueue.cyclesToFirstEvent;
  }

  finishFragment(opsExecuted) {
    const cycles = opsExecuted - this.fragmentCycles;
    this.fragmentOps = -1;
    this.fragmentCycles = 0;
    this.rspFragmentOps = 0;
    if (!kAccurateCountUpdating) {
      this.controlCountValue += cycles;
    }
    this.eventQueue.incrementCount(cycles);
  }

  getRegS32Lo(r) { return this.gprS32[r * 2 + 0]; }
  getRegS32Hi(r) { return this.gprS32[r * 2 + 1]; }
  getRegU32Lo(r) { return this.gprU32[r * 2 + 0]; }
  getRegS64(r) { return this.gprS64[r]; }
  getRegU64(r) { return this.gprU64[r]; }

  // Compare every bit without materializing BigInts from the register file.
  regsEqual(s, t) {
    return this.gprU32[s * 2] === this.gprU32[t * 2] &&
      this.gprU32[s * 2 + 1] === this.gprU32[t * 2 + 1];
  }

  regIsPositive(r) {
    const hi = this.gprS32[r * 2 + 1];
    return hi >= 0 && (hi | this.gprS32[r * 2]) !== 0;
  }

  setRegU64(r, v) {
    // TODO: Avoid the need for this in dynarec code.
    if (r == 0) {
      return;
    }
    // This shouldn't be needed but there seems to be a bug with BigInts > 64 bits.
    // TODO: check still needed with BigUint64Array.
    const truncated = v & u64Max;
    this.gprU64[r] = truncated;
  }

  setRegU64Masked(r, v, m) {
    // TODO: Avoid the need for this in dynarec code.
    if (r == 0) {
      return;
    }
    this.gprU64[r] = (this.gprU64[r] & ~m) | (v & m);
  }

  setRegS64LoHi(r, lo, hi) {
    // TODO: Avoid the need for this in dynarec code.
    if (r == 0) {
      return;
    }
    this.gprS32[r * 2 + 0] = lo;
    this.gprS32[r * 2 + 1] = hi;
  }

  setRegS32ExtendMasked(r, v, m) {
    // TODO: Avoid the need for this in dynarec code.
    if (r == 0) {
      return;
    }
    const result = (this.gprS32[r * 2 + 0] & ~m) | (v & m);
    this.gprS32[r * 2 + 0] = result;
    this.gprS32[r * 2 + 1] = result >> 31;
  }

  setRegS32Extend(r, v) {
    // TODO: Avoid the need for this in dynarec code.
    if (r == 0) {
      return;
    }
    this.gprS32[r * 2 + 0] = v;
    this.gprS32[r * 2 + 1] = v >> 31;
  }

  setRegU32Extend(r, v) {
    // TODO: Avoid the need for this in dynarec code.
    if (r == 0) {
      return;
    }
    this.gprU32[r * 2 + 0] = v;
    this.gprU32[r * 2 + 1] = 0;
  }

  getMultLoS64() { return this.multLoS64[0]; }
  getMultLoU64() { return this.multLoU64[0]; }
  setMultLoS32Extend(v) { this.multLoS64[0] = BigInt.asIntN(32, v); }
  setMultLoS64(v) { this.multLoS64[0] = v; }
  setMultLoU64(v) { this.multLoU64[0] = v; }
  setMultLoS64LoHi(lo, hi) {
    this.multLoS32[0] = lo;
    this.multLoS32[1] = hi;
  }

  getMultHiS64() { return this.multHiS64[0]; }
  getMultHiU64() { return this.multHiU64[0]; }
  setMultHiS32Extend(v) { this.multHiS64[0] = BigInt.asIntN(32, v); }
  setMultHiS64(v) { this.multHiS64[0] = v; }
  setMultHiU64(v) { this.multHiU64[0] = v; }
  setMultHiS64LoHi(lo, hi) {
    this.multHiS32[0] = lo;
    this.multHiS32[1] = hi;
  }

  setControlS32Extend(r, v) {
    this.controlRegS32[r * 2 + 1] = v >> 31;
    this.setControlU32(r, v);
  }
  setControlU32(r, v) {
    this.controlRegU32[r * 2 + 0] = v;
    if (r === cpu0reg.controlEntryHi) {
      this.currentASID = v & TLBHI_PIDMASK32;
    }
  }
  getControlU32(r) { return this.controlRegU32[r * 2 + 0]; }
  getControlS32(r) { return this.controlRegS32[r * 2 + 0]; }

  setControlU64(r, v) {
    this.controlRegU64[r] = v;
    if (r === cpu0reg.controlEntryHi) {
      this.currentASID = this.controlRegU32[cpu0reg.controlEntryHi * 2] & TLBHI_PIDMASK32;
    }
  }
  getControlU64(r) { return this.controlRegU64[r]; }

  maskControlBits32(r, mask, value) {
    this.setControlU32(r, (this.controlRegU32[r * 2 + 0] & ~mask) | (value & mask));
  }
  setControlBits32(r, value) {
    this.setControlU32(r, this.controlRegU32[r * 2 + 0] | value);
  }
  clearControlBits32(r, value) {
    this.setControlU32(r, this.controlRegU32[r * 2 + 0] & ~value);
  }

  maskControlBits64(r, mask, value) {
    this.setControlU64(r, (this.controlRegU64[r] & ~mask) | (value & mask));
  }

  reset() {
    this.hardware.fragmentCache.reset();
    this.fragmentOps = -1;
    this.fragmentCycles = 0;
    this.rspFragmentOps = 0;
    this.compatibilityHacks = this.hardware.enableCompatibilityHacks ? getCompatibilityHacks(this.hardware.rominfo.id) : null;

    for (let i = 0; i < 32; ++i) {
      this.gprU64[i] = 0n;
      this.controlRegU64[i] = 0n;
    }
    this.currentASID = 0;
    for (let i = 0; i < 32; ++i) {
      this.tlbEntries[i].update(i, 0, 0x80000000n, 0, 0);
    }
    this.invalidateTLBCache();

    this.pc = 0;
    this.delayPC = null;
    this.nextPC = 0;
    this.branchTarget = null;

    this.stuffToDo = 0;

    this.eventQueue.reset();

    this.multLoU32[0] = this.multLoU32[1] = 0;
    this.multHiU32[0] = this.multHiU32[1] = 0;

    this.setControlU32(cpu0reg.controlRand, 32 - 1);
    this.setControlU32(cpu0reg.controlStatus, 0x70400004);
    this.setControlU32(cpu0reg.controlConfig, 0x7006e463);

    this.cop1ControlChanged();
  }

  cop1ControlChanged() {
    const control = this.getControlU32(cpu0reg.controlStatus);
    const enable = (control & SR_CU1) !== 0;
    simpleTable[0x11] = enable ? executeCop1 : executeCop1_disabled;

    // TODO: this is a bit gross. Maybe there could be a shared register set and both CPU0 and CPU1 have a view?
    if (this.hardware.cpu1) {
      this.hardware.cpu1.fullMode = (control & SR_FR) !== 0;
    }
  }

  /**
   * Moves a signed 32-bit value to a control register. Keep the frequent
   * Status, EPC and timer writes in Number arithmetic; other registers use the
   * full-width path for their masking and sign-extension rules.
   */
  moveToControl32(controlReg, newValue) {
    this.lastControlRegWrite = newValue;
    switch (controlReg) {
      case cpu0reg.controlStatus:
        this.setStatus(newValue);
        break;
      case cpu0reg.controlCount:
        this.setCount(newValue);
        break;
      case cpu0reg.controlCompare:
        this.setCompare(newValue >>> 0);
        break;
      case cpu0reg.controlEPC:
      case cpu0reg.controlTagLo:
      case cpu0reg.controlTagHi:
      case cpu0reg.controlErrorEPC:
        this.setControlS32Extend(controlReg, newValue);
        break;
      default:
        this.moveToControl(controlReg, BigInt(newValue));
        break;
    }
  }

  /**
   * Moves the software-provided value to the control register, obeying masking.
   * @param {number} controlReg The control register to update.
   * @param {bigint} newValue The value to set.
   */
  moveToControl(controlReg, newValue) {
    this.lastControlRegWrite = newValue;

    switch (controlReg) {
      case cpu0reg.controlIndex:
        this.setControlU64(controlReg, newValue & indexWritableBits);
        break;

      case cpu0reg.controlEntryLo0:
      case cpu0reg.controlEntryLo1:
        this.setControlU64(controlReg, newValue & entryLoWritableBits);
        break;

      case cpu0reg.controlContext:
        this.setControlU64(controlReg, newValue & contextWriteableBits);
        break;

      case cpu0reg.controlPageMask:
        this.setControlU64(controlReg, newValue & pageMaskWritableBits);
        break;

      case cpu0reg.controlWired:
        this.setControlU64(controlReg, newValue & wiredWritableBits);
        // Set to top limit on write to wired
        this.setControlU64(cpu0reg.controlRand, 31n);
        break;

      case cpu0reg.controlEntryHi:
        this.setControlU64(controlReg, newValue & entryHiWritableBits);
        break;

      case cpu0reg.controlRand:
      case cpu0reg.controlBadVAddr:
      case cpu0reg.controlPRId:
      case cpu0reg.controlCacheErr:
        // All these registers are read-only
        break;

      case cpu0reg.controlConfig:
        this.maskControlBits64(controlReg, configWritableBits, newValue);
        break;

      case cpu0reg.controlCause:
        logger.log(`Setting cause register to ${toString32(newValue)}`);
        n64js.check(newValue === 0n, 'Should only write 0 to Cause register.');
        this.maskControlBits64(controlReg, causeWritableBits, newValue);
        break;

      case cpu0reg.controlStatus:
        this.setStatus(Number(newValue & u32MaxBigInt));
        break;
      case cpu0reg.controlCount:
        this.setCount(Number(newValue & u32MaxBigInt));
        break;
      case cpu0reg.controlCompare:
        this.setCompare(Number(newValue & 0xffff_ffffn));
        break;

      case cpu0reg.controlXContext:
        this.maskControlBits64(controlReg, xContextWritableBits, newValue);
        break;

      case cpu0reg.controlEPC:
      case cpu0reg.controlTagLo:
      case cpu0reg.controlTagHi:
        this.setControlU64(controlReg, newValue);
        break;

      case cpu0reg.controlLLAddr:
        this.maskControlBits64(controlReg, llAddrWritableBits, newValue);
        break;

      case cpu0reg.controlInvalid7:
      case cpu0reg.controlInvalid21:
      case cpu0reg.controlInvalid22:
      case cpu0reg.controlInvalid23:
      case cpu0reg.controlInvalid24:
      case cpu0reg.controlInvalid25:
      case cpu0reg.controlInvalid31:
        // Ignore writes.
        // Reads from invalid control registers will use the value last written to any control register.
        break;

      case cpu0reg.controlParityError:
        this.setControlU64(controlReg, newValue & eccWritableBits);
        break;

      case cpu0reg.controlErrorEPC:
        this.setControlU64(controlReg, newValue);
        break;

      default:
        this.setControlU64(controlReg, newValue);
        logger.log(`Write to cpu0 control register. ${toString64(newValue)} --> ${cop0ControlRegisterNames[controlReg]}`);
        break;
    }
  }

  /** Returns the low 32 bits of a control register as a Number. */
  moveFromControl32(controlReg) {
    switch (controlReg) {
      case cpu0reg.controlCause:
        this.checkCauseIP3Consistent();
        return this.getControlS32(controlReg);
      case cpu0reg.controlRand:
        return this.getRandom();
      case cpu0reg.controlInvalid7:
      case cpu0reg.controlInvalid21:
      case cpu0reg.controlInvalid22:
      case cpu0reg.controlInvalid23:
      case cpu0reg.controlInvalid24:
      case cpu0reg.controlInvalid25:
      case cpu0reg.controlInvalid31:
        return typeof this.lastControlRegWrite === 'bigint'
          ? Number(BigInt.asIntN(32, this.lastControlRegWrite))
          : this.lastControlRegWrite;
      case cpu0reg.controlCount:
        return Math.floor(this.controlCountValue / 2) | 0;
      default:
        return this.getControlS32(controlReg);
    }
  }

  /**
   * Returns the control register value.
   * @param {number} controlReg The control register to get.
   * @returns {bigint} The register value.
   */
  moveFromControl(controlReg) {
    // Check consistency
    if (controlReg === cpu0reg.controlCause) {
      this.checkCauseIP3Consistent();
    }

    switch (controlReg) {
      case cpu0reg.controlRand:
        return BigInt(this.getRandom());
      case cpu0reg.controlInvalid7:
      case cpu0reg.controlInvalid21:
      case cpu0reg.controlInvalid22:
      case cpu0reg.controlInvalid23:
      case cpu0reg.controlInvalid24:
      case cpu0reg.controlInvalid25:
      case cpu0reg.controlInvalid31:
        // Reads from invalid control registers will use the value last written to any control register.
        return BigInt(this.lastControlRegWrite);
      case cpu0reg.controlCount:
        // COUNT increments by 1 for every 2 ops executed.
        return BigInt(this.controlCountValue) >> 1n;
      default:
        return this.getControlU64(controlReg);
    }
  }

  breakExecution() {
    this.stuffToDo |= kStuffToDoHalt;
  }

  run(cycles) {
    this.stuffToDo &= ~kStuffToDoHalt;

    this.checkCauseIP3Consistent();
    n64js.hardware().checkSIStatusConsistent();

    this.addRunForCyclesEvent(cycles);

    while (this.hasEvent(kEventRunForCycles)) {
      try {
        // NB: the bulk of run() is implemented as a separate function.
        // v8 won't optimise code with try/catch blocks, so structuring the code in this way allows runImpl to be optimised.
        this.runImpl();
        break;
      } catch (e) {
        if (this.fragmentOps >= 0) {
          const completedOps = this.fragmentOps;
          this.finishFragment(completedOps);
          if (performanceProfile.enabled) {
            performanceProfile.counters.fragmentRuns++;
            performanceProfile.counters.compiledOps += completedOps + (e instanceof EmulatedException ? 1 : 0);
          }
        }
        if (e instanceof EmulatedException) {
          // If we hit an emulated exception we apply the nextPC (which should have been set to an exception vector) and continue looping.
          this.handleEmulatedException();
        } else if (e instanceof BreakpointException) {
          n64js.stopForBreakpoint();
        } else {
          // Other exceptions are bad news, so display an error and bail out.
          n64js.halt('Exception :' + e, { error: e });
          break;
        }
      }
    }

    // Clean up any kEventRunForCycles events before we bail out
    let cyclesRemaining = this.removeEvent(kEventRunForCycles);

    // If the event no longer exists, assume we've executed all the cycles
    if (cyclesRemaining < 0) {
      cyclesRemaining = 0;
    }
    if (cyclesRemaining < cycles) {
      this.opsExecuted += cycles - cyclesRemaining;
    }
  }

  runImpl() {
    const eventQueue = this.eventQueue;
    const profiling = performanceProfile.enabled;

    while (this.hasEvent(kEventRunForCycles)) {
      let fragment = this.hardware.fragmentCache.lookupFragment(this.pc);

      while (!this.stuffToDo) {

        if (fragment !== null && fragment.func !== undefined) {
          fragment = profiling
            ? executeFragmentProfiled(fragment, this, eventQueue)
            : executeFragment(fragment, this, eventQueue);
        } else {
          // Validate only immediately before execution, including cached
          // successors. Lookup may happen before an interrupt changes RAM.
          if (fragment?.cachedFunc) {
            revalidateFragment(fragment, this);
            if (fragment.func) {
              continue;
            }
          }
          if (profiling) {
            performanceProfile.counters.interpretedOps++;
          }

          if (!rsp.halted) {
            rsp.step();
            if (this.stuffToDo) {
              // RSP can generate interrupt which can be cleared by CPU.
              // TODO: for performance we should throw an exception when
              // an interrupt is raised and avoid testing this every instruction.
              break;
            }
          }

          // Take a copy of this, so we can refer to it later.
          const pc = this.pc;
          // Signed copy of the program counter so we can do fast memory lookups.
          const signedPC = this.pc | 0;

          // NB: set nextPC before fetching the instruction so fault handlers observe the expected state.
          this.nextPC = this.delayPC ?? (this.pc >= 0xfffffffc ? (this.pc + 4) >>> 0 : this.pc + 4);

          // Fetch without throwing EmulatedException on alignment or TLB faults
          // so interpreter instruction-fetch misses avoid JS stack unwinding.
          let instruction = this.fetchInstruction(signedPC);
          if (instruction < 0) {
            fragment = this.handleInstructionFetchFault();
            continue;
          }

          // Consume all startup hacks through one check, before instructions
          // enter compiled fragments. Delays are charged after execution so
          // events see the completed PC/delay-slot state.
          let cycles = 1;
          if (this.compatibilityHacks) {
            const result = applyCompatibilityHacks(this.compatibilityHacks, this.hardware.ram, pc, instruction);
            if (result) {
              cycles += result.cycles;
              if (result.codeChanged) {
                // Any member (or virtual alias) may already have compiled code,
                // even if the trigger word is unchanged. Flush the active trace too.
                this.hardware.fragmentCache.reset();
                fragment = null;
              }
              instruction = result.instruction;
            }
            if (this.compatibilityHacks.size === 0) {
              this.compatibilityHacks = null;
            }
          }

          const entryDelayPC = this.delayPC;
          this.branchTarget = null;
          const fragmentGeneration = fragment?.generation;
          executeOp(instruction);

          this.pc = this.nextPC;
          this.delayPC = this.branchTarget;
          this.incrementCount(cycles);
          //this.checkCauseIP3Consistent();
          //n64js.hardware().checkSIStatusConsistent();

          eventQueue.incrementCount(cycles);

          // If we have a fragment, we're assembling code as we go
          if (fragment && fragment.generation !== fragmentGeneration) {
            // CACHE can discard the trace we were assembling. Do not append
            // this instruction to an empty body still keyed by the old entry PC.
            fragment = this.hardware.fragmentCache.lookupFragment(this.pc);
          } else if (fragment) {
            fragment = addOpToFragment(fragment, pc, instruction, this, entryDelayPC);
          } else {
            // If there's no current fragment and we branch backwards, this is possibly a new loop
            if (this.pc < pc) {
              fragment = this.hardware.fragmentCache.lookupFragment(this.pc);
            }
          }
        }
      }

      this.stuffToDo &= ~kStuffToDoBreakout;

      if (this.stuffToDo & kStuffToDoCheckInterrupts) {
        this.stuffToDo &= ~kStuffToDoCheckInterrupts;
        this.handleInterrupt();
      } else if (this.stuffToDo & kStuffToDoHalt) {
        break;
      } else if (this.stuffToDo) {
        n64js.warn("Don't know how to handle this event!");
        break;
      }
    }
  }

  handleEmulatedException() {
    this.pc = this.nextPC;
    this.delayPC = null;
    this.branchTarget = null;
    this.incrementCount(1);
    this.eventQueue.incrementCount(1);
  }

  handleInstructionFetchFault() {
    this.handleEmulatedException();
    return this.stuffToDo ? null : this.hardware.fragmentCache.lookupFragment(this.pc);
  }

  isIdlePollSafeAddress(address) {
    return isIdlePollSafeAddress(address);
  }

  tryTranslateRDRAMCounter(address, is64Bit) {
    const u = address >>> 0;
    const size = is64Bit ? 8 : 4;
    if ((u & 3) !== 0) {
      return -1;
    }
    if (((u & 0xc0000000) >>> 0) === 0x80000000) {
      const phys = u & 0x1fffffff;
      return phys + size <= this.ramDV.byteLength ? phys : -1;
    }
    // For TLB-mapped 64-bit counters, require both 32-bit words on the same 4 KiB page.
    if (is64Bit && (u & 0xffc) === 0xffc) {
      return -1;
    }
    const page = u >>> 12;
    const slot = tlbCacheSlot(page);
    if (this.tlbWriteTags[slot] !== this.tlbCacheTag(page)) {
      return -1;
    }
    const phys = (this.tlbPhysPages[slot] | (u & 0xfff)) >>> 0;
    return phys + size <= this.ramDV.byteLength ? phys : -1;
  }

  isIdlePollSafeAndDisjoint(address, loadSize, counterPhys, counterSize) {
    if (!isIdlePollSafeAddress(address)) {
      return false;
    }
    const u = address >>> 0;
    let phys;
    if (((u & 0xc0000000) >>> 0) === 0x80000000) {
      phys = u & 0x1fffffff;
      if (phys >= 0x00800000) {
        return true;
      }
    } else {
      const translated = this.tryTranslateRead(u);
      if (translated === null) {
        return false;
      }
      phys = translated >>> 0;
    }
    return phys + loadSize <= counterPhys || phys >= counterPhys + counterSize;
  }

  skipMemCounterLoop(opsExecuted, loopOps, counterPhys, delta, is64Bit, carriedStoreReg) {
    if (performanceProfile.enabled) {
      performanceProfile.counters.speedHackAttempts++;
    }
    if (!rsp.halted) {
      if (performanceProfile.enabled) {
        performanceProfile.counters.speedHackRSPActive++;
      }
      return true;
    }

    const firedEvent = this.eventQueue.firstEvent !== null &&
      (opsExecuted - this.fragmentCycles) >= this.eventQueue.cyclesToFirstEvent;
    this.syncFragmentCycles(opsExecuted);
    if (firedEvent || this.stuffToDo) {
      return false;
    }

    // Skip `iters - 1` whole iterations so at least 1 real iteration runs
    // afterwards to recompute every temporary GPR bit-for-bit identically.
    if (this.eventQueue.firstEvent && this.eventQueue.cyclesToFirstEvent > loopOps * 2) {
      const iters = Math.floor((this.eventQueue.cyclesToFirstEvent - 1) / loopOps) - 1;
      const toSkip = iters * loopOps;
      if (toSkip > 0) {
        if (is64Bit) {
          const hi = BigInt(this.ramDV.getUint32(counterPhys, false));
          const lo = BigInt(this.ramDV.getUint32(counterPhys + 4, false));
          const next = BigInt.asUintN(64, ((hi << 32n) | lo) + BigInt(iters) * BigInt(delta));
          this.ramDV.setUint32(counterPhys, Number(next >> 32n), false);
          this.ramDV.setUint32(counterPhys + 4, Number(next & 0xffffffffn), false);
        } else {
          const cur = this.ramDV.getUint32(counterPhys, false);
          const next = (cur + Math.imul(iters | 0, delta | 0)) >>> 0;
          this.ramDV.setUint32(counterPhys, next, false);
          if (carriedStoreReg !== 0) {
            this.advanceCounterReg(carriedStoreReg, iters, delta, false);
          }
        }
        this.eventQueue.cyclesToFirstEvent -= toSkip;
        this.controlCountValue += toSkip;
        if (performanceProfile.enabled) {
          performanceProfile.counters.speedHackActivations++;
          performanceProfile.counters.speedHackSkippedCycles += toSkip;
        }
      }
    }

    return true;
  }

  advanceCounterReg(reg, iters, delta, is64Bit) {
    if (iters <= 0 || reg === 0) {
      return;
    }
    if (is64Bit) {
      const nextVal = BigInt.asUintN(64, this.gprU64[reg] + BigInt(iters) * BigInt(delta));
      this.setRegU64(reg, nextVal);
    } else {
      const nextLo = (this.gprS32[reg * 2] + Math.imul(iters | 0, delta | 0)) | 0;
      this.setRegS32Extend(reg, nextLo);
    }
  }

  skipIdempotentLoop(opsExecuted, loopOps) {
    return this.skipSelfLoopCycles(opsExecuted, loopOps, 0, 0, false);
  }

  skipCounterLoop(opsExecuted, loopOps, reg, delta, is64Bit) {
    return this.skipSelfLoopCycles(opsExecuted, loopOps, reg, delta, is64Bit);
  }

  skipSelfLoopCycles(opsExecuted, loopOps, counterReg, counterDelta, counterIs64Bit) {
    if (performanceProfile.enabled) {
      performanceProfile.counters.speedHackAttempts++;
    }
    if (!rsp.halted) {
      if (performanceProfile.enabled) {
        performanceProfile.counters.speedHackRSPActive++;
      }
      return true;
    }

    const firedEvent = this.eventQueue.firstEvent !== null &&
      (opsExecuted - this.fragmentCycles) >= this.eventQueue.cyclesToFirstEvent;
    this.syncFragmentCycles(opsExecuted);
    if (firedEvent || this.stuffToDo) {
      return false;
    }

    // Respect all queued events including kEventRunForCycles so cpu.run(cycles)
    // callers and tests never overshoot their requested cycle budget.
    if (this.eventQueue.firstEvent && this.eventQueue.cyclesToFirstEvent > loopOps) {
      const iters = Math.floor((this.eventQueue.cyclesToFirstEvent - 1) / loopOps);
      const toSkip = iters * loopOps;
      if (toSkip > 0) {
        this.eventQueue.cyclesToFirstEvent -= toSkip;
        this.controlCountValue += toSkip;
        if (counterReg !== 0) {
          this.advanceCounterReg(counterReg, iters, counterDelta, counterIs64Bit);
        }
        if (performanceProfile.enabled) {
          performanceProfile.counters.speedHackActivations++;
          performanceProfile.counters.speedHackSkippedCycles += toSkip;
        }
      }
    }

    return true;
  }

  speedHack(unconditional = false) {
    if (performanceProfile.enabled) {
      performanceProfile.counters.speedHackAttempts++;
    }
    if (!rsp.halted) {
      if (performanceProfile.enabled) {
        performanceProfile.counters.speedHackRSPActive++;
      }
      return;
    }
    if (this.delayPC !== null) {
      return;
    }
    const delayPC = (this.pc + 4) >>> 0;
    if ((delayPC & 3) !== 0) {
      return;
    }
    if (((delayPC & 0xc0000000) >>> 0) !== 0x80000000 && this.tryTranslateRead(delayPC) === null) {
      return;
    }
    if (this.compatibilityHacks?.has(delayPC)) {
      return;
    }
    const nextInstruction = n64js.hardware().memMap.readMemoryInternal32(delayPC);
    const delayInfo = classifyCounterDelaySlot(nextInstruction, speedHackDelayInfo);
    if (!delayInfo || (delayInfo.kind !== 'nop' && !unconditional)) {
      if (performanceProfile.enabled) {
        performanceProfile.counters.speedHackNonNopDelay++;
      }
      return;
    }

    if (delayInfo.kind === 'nop') {
      // Ignore the kEventRunForCycles event.
      const runCountdown = this.removeEvent(kEventRunForCycles);

      // We should always have at least one event, but double-check this.
      const toSkip = this.eventQueue.skipToNextEvent(1);
      if (performanceProfile.enabled) {
        performanceProfile.counters.speedHackActivations++;
        performanceProfile.counters.speedHackSkippedCycles += toSkip;
      }
      this.controlCountValue += toSkip;

      // Re-add the kEventRunForCycles event
      if (runCountdown >= 0) {
        this.addRunForCyclesEvent(runCountdown);
      }
      return;
    }

    // Unconditional 2-op counter loop (branch + ADDIU/DADDIU reg, reg, delta).
    // Respect kEventRunForCycles and advance by whole 2-cycle iterations,
    // leaving at least 2 cycles so the current branch + delay slot execute
    // normally and land on the exact PC, count, and counter register value.
    if (this.eventQueue.firstEvent && this.eventQueue.cyclesToFirstEvent >= 4) {
      const iters = Math.floor((this.eventQueue.cyclesToFirstEvent - 2) / 2);
      const toSkip = iters * 2;
      if (toSkip > 0) {
        this.eventQueue.cyclesToFirstEvent -= toSkip;
        this.controlCountValue += toSkip;
        this.advanceCounterReg(delayInfo.reg, iters, delayInfo.delta, delayInfo.kind === 'daddiu');
        if (performanceProfile.enabled) {
          performanceProfile.counters.speedHackActivations++;
          performanceProfile.counters.speedHackSkippedCycles += toSkip;
        }
      }
    }
  }

  updateCause3() {
    const miRegDevice = n64js.hardware().miRegDevice;
    if (miRegDevice.interruptsUnmasked()) {
      this.setControlBits32(cpu0reg.controlCause, CAUSE_IP3);
      this.updateStuffToDoForInterrupts();
    } else {
      this.clearControlBits32(cpu0reg.controlCause, CAUSE_IP3);
    }

    this.checkCauseIP3Consistent();
  }

  checkCauseIP3Consistent() {
    const miRegDevice = n64js.hardware().miRegDevice;
    const miIntr = miRegDevice.interruptsUnmasked();
    const causeIP3 = (this.getControlU32(cpu0reg.controlCause) & CAUSE_IP3) !== 0;
    assert(miIntr === causeIP3, `CAUSE_IP3 ${causeIP3} inconsistent with MI_INTR_REG ${miIntr}`);
  }

  statusRegisterChanged() {
    this.cop1ControlChanged();
    this.updateStuffToDoForInterrupts();
  }

  checkForUnmaskedInterrupts() {
    const sr = this.getControlU32(cpu0reg.controlStatus);

    // Ensure ERL/EXL are clear and IE is set
    if ((sr & (SR_EXL | SR_ERL | SR_IE)) === SR_IE) {
      // Check if interrupts are actually pending, and wanted
      const cause = this.getControlU32(cpu0reg.controlCause);
      if ((sr & cause & CAUSE_IPMASK) !== 0) {
        return true;
      }
    }

    return false;
  }

  updateStuffToDoForInterrupts() {
    if (this.checkForUnmaskedInterrupts()) {
      this.stuffToDo |= kStuffToDoCheckInterrupts;
    } else {
      this.stuffToDo &= ~kStuffToDoCheckInterrupts;
    }
  }

  setBadVAddr(address64) {
    this.setControlU64(cpu0reg.controlBadVAddr, address64);
  }

  setContext(address64) {
    const address32 = Number(address64 & 0xffffffffn);
    const context = getAddress32VPN2(address32) << TLBCTXT_VPNSHIFT;
    this.maskControlBits32(cpu0reg.controlContext, TLBCTXT_VPNMASK, context);
  }

  setXContext(address64) {
    const xcontext = (getAddress64VPN2(address64) << xContextBadVPN2Shift) | (getAddress64R(address64) << xContextRShift);
    const xContextMask = xContextBadVPN2Mask | xContextRMask;
    this.maskControlBits64(cpu0reg.controlXContext, xContextMask, xcontext);
  }

  checkCopXUsable(copIdx) {
    // TODO: this probably needs to throw a JS exception which is caught in `run`.
    // to ensure bookkeeping (like updating the delayPC) isn't run.
    const bit = 1 << (SR_CUSHIFT + copIdx);
    const usable = (this.controlRegU32[cpu0reg.controlStatus * 2] & bit) !== 0;
    if (!usable) {
      this.raiseCopXUnusable(copIdx);
      return false;
    }
    return true;
  }

  maybeRaiseTRAPException(cond) {
    if (cond) {
      this.raiseTRAPException();
    }
  }

  raiseCopXUnusable(copIdx) { this.raiseExceptionCopCode(E_VEC, copIdx, cpu0reg.causeExcCodeCpU); }
  raiseSYSCALLException() { this.raiseExceptionCopCode(E_VEC, 0, cpu0reg.causeExcCodeSys); }
  raiseBREAKException() { this.raiseExceptionCopCode(E_VEC, 0, cpu0reg.causeExcCodeBp); }
  raiseRESERVEDException(copIdx) { this.raiseExceptionCopCode(E_VEC, copIdx, cpu0reg.causeExcCodeRI); }
  raiseTRAPException() { this.raiseExceptionCopCode(E_VEC, 0, cpu0reg.causeExcCodeTr); }
  raiseOverflowException() { this.raiseExceptionCopCode(E_VEC, 0, cpu0reg.causeExcCodeOv); }
  raiseFPE() { this.raiseExceptionCopCode(E_VEC, 0, cpu0reg.causeExcCodeFPE); }

  raiseAdELException(address32) { this.raiseAddressException(E_VEC, cpu0reg.causeExcCodeAdEL, address32); }
  raiseAdESException(address32) { this.raiseAddressException(E_VEC, cpu0reg.causeExcCodeAdES, address32); }

  raiseTLBException(vec, excCode, address32) {
    // TODO: plumb 64 bit addresses everywhere.
    const address64 = BigInt(address32 >> 0);
    this.setBadVAddr(address64);
    this.setContext(address64);
    this.setXContext(address64);
    this.maskControlBits64(cpu0reg.controlEntryHi, TLBHI_VPN2MASK, address64);
    this.raiseExceptionCopCode(vec, 0, excCode);
  }

  raiseAddressException(vec, code, address32) {
    // TODO: plumb 64 bit addresses everywhere.
    const address64 = BigInt(address32 >> 0);
    this.setBadVAddr(address64);
    this.setContext(address64);
    this.setXContext(address64);
    this.raiseExceptionCopCode(vec, 0, code);
  }

  raiseExceptionCopCode(vec, copIdx, excCode) {
    const mask = CAUSE_EXCMASK | CAUSE_CEMASK;
    const code = excCode << cpu0reg.causeExcShift;
    const ce = copIdx << CAUSE_CESHIFT;
    this.raiseException(mask, code | ce, vec);
  }

  raiseException(mask, exception, excVec) {
    this.maskControlBits32(cpu0reg.controlCause, mask, exception);
    this.setControlBits32(cpu0reg.controlStatus, SR_EXL);

    if (this.delayPC !== null) {
      this.setControlBits32(cpu0reg.controlCause, CAUSE_BD);
      this.setControlS32Extend(cpu0reg.controlEPC, this.pc - 4);
    } else {
      this.clearControlBits32(cpu0reg.controlCause, CAUSE_BD);
      this.setControlS32Extend(cpu0reg.controlEPC, this.pc);
    }
    this.nextPC = excVec;
  }

  handleInterrupt() {
    if (this.checkForUnmaskedInterrupts()) {
      this.raiseException(CAUSE_EXCMASK, cpu0reg.causeExcCodeInt << cpu0reg.causeExcShift, E_VEC);
      // This is handled outside of the main dispatch loop, so need to update pc directly.
      this.pc = E_VEC;
      this.delayPC = null;

    } else {
      assert(false, "Was expecting an unmasked interrupt - something wrong with kStuffToDoCheckInterrupts?");
    }
  }

  setStatus(value) {
    this.setControlU32(cpu0reg.controlStatus, value & statusWritableBits);
    this.controlRegU32[cpu0reg.controlStatus * 2 + 1] = 0;
    this.statusRegisterChanged();
  }

  setCount(value) {
    this.controlCountValue = (value >>> 0) * 2;
    this.updateCompareEvent();
  }

  setCompare(value) {
    this.clearControlBits32(cpu0reg.controlCause, CAUSE_IP8);
    this.updateStuffToDoForInterrupts();
    this.setControlU32(cpu0reg.controlCompare, value);
    this.updateCompareEvent();
  }

  updateCompareEvent() {
    // COUNT increments every two CPU cycles and wraps at 32 bits. If it
    // already equals COMPARE, the next match is a full COUNT period away.
    const count = Math.floor(this.controlCountValue / 2) >>> 0;
    const compare = this.getControlU32(cpu0reg.controlCompare);
    const ticks = ((compare - count) >>> 0) || 0x1_0000_0000;
    // Keep the current half-tick phase and don't truncate the 33-bit delay.
    const cycles = ticks * 2 - (this.controlCountValue & 1);
    this.removeEvent(kEventCompare);
    this.addCompareEvent(cycles);
  }

  // Provide some wrappers to the event queue.
  addEvent(type, cycles, handler) {
    this.flushFragmentCycles();
    return this.eventQueue.addEvent(type, cycles, handler);
  }
  removeEvent(type) {
    this.flushFragmentCycles();
    return this.eventQueue.removeEvent(type);
  }
  getCyclesUntilEvent(type) {
    this.flushFragmentCycles();
    return this.eventQueue.getCyclesUntilEvent(type);
  }
  hasEvent(type) { return this.eventQueue.hasEvent(type); }

  addCompareEvent(cycles) {
    this.addEvent(kEventCompare, cycles, () => {
      this.setControlBits32(cpu0reg.controlCause, CAUSE_IP8);
      this.updateStuffToDoForInterrupts();
    });
  }

  addRunForCyclesEvent(cycles) {
    this.addEvent(kEventRunForCycles, cycles, () => {
      this.stuffToDo |= kStuffToDoBreakout;
    });
  }

  /**
   * Sets this CPU's random source. Omit the source to restore Math.random.
   * CPU resets preserve the source; callers manage any seed or sequence state.
   * @param {function(): number} [randomSource=Math.random] Returns a value in [0, 1).
   */
  setRandomSource(randomSource = Math.random) {
    this.randomSource = randomSource;
  }

  getRandom() {
    // If wired >=32 values in the range [0,64) are returned, else [wired, 32)
    const wired = this.getControlU32(cpu0reg.controlWired);
    const min = wired >= 32 ? 0 : (wired & 31);
    const max = wired >= 32 ? 64 : 32;

    const random = Math.floor(this.randomSource() * (max - min)) + min;
    assert(random >= min && random < max, `Ooops - random should be in range [${min},${max}), but got ${random}`);
    return random;
  }

  setTLB(indexRaw) {
    const index = indexRaw & 31;
    const pagemask = this.getControlU32(cpu0reg.controlPageMask);
    const entryhi = this.getControlU64(cpu0reg.controlEntryHi);
    const entrylo1 = this.getControlU32(cpu0reg.controlEntryLo1);
    const entrylo0 = this.getControlU32(cpu0reg.controlEntryLo0);

    this.tlbEntries[index].update(index, pagemask, entryhi, entrylo0, entrylo1);
  }

  tlbWriteIndex() {
    this.setTLB(this.getControlU32(cpu0reg.controlIndex));
  }

  tlbWriteRandom() {
    this.setTLB(this.getRandom());
  }

  tlbRead() {
    const index = this.getControlU32(cpu0reg.controlIndex) & 0x1f;
    const tlb = this.tlbEntries[index];

    // TODO: can hiMask be simplified (perhaps bake the mask into the tlb.hi value)?
    // TODO: Why does the pfn mask not seem to match TLBLO_PFNMASK? Is ultra header buggy?
    const hiMask = (TLBHI_RMASK | TLBHI_VPN2MASK | TLBHI_PIDMASK) & BigInt(~tlb.pagemask);
    const pfnMask = 0x03ff_ffff;

    this.setControlU32(cpu0reg.controlPageMask, tlb.pagemask);
    this.setControlU64(cpu0reg.controlEntryHi, tlb.hi & hiMask);
    this.setControlU32(cpu0reg.controlEntryLo0, tlb.pfne & pfnMask);
    this.setControlU32(cpu0reg.controlEntryLo1, tlb.pfno & pfnMask);

    if (kDebugTLB) {
      logger.log('TLB Read Index ' + toString8(index) + '.');
      logger.log('  PageMask: ' + toString32(this.getControlU32(cpu0reg.controlPageMask)));
      logger.log('  EntryHi:  ' + toString64(this.getControlU64(cpu0reg.controlEntryHi)));
      logger.log('  EntryLo0: ' + toString32(this.getControlU32(cpu0reg.controlEntryLo0)));
      logger.log('  EntryLo1: ' + toString32(this.getControlU32(cpu0reg.controlEntryLo1)));
    }
  }

  tlbProbe() {
    const entryHi = this.getControlU64(cpu0reg.controlEntryHi);
    const entryHiPID = entryHi & TLBHI_PIDMASK;

    for (let i = 0; i < 32; ++i) {
      const tlb = this.tlbEntries[i];
      // VPN and R should match.
      const vpnAndRMask = tlb.vpnmask64 | TLBHI_RMASK;
      if ((tlb.hi & vpnAndRMask) !== (entryHi & vpnAndRMask)) {
        continue;
      }
      // ASID should match, or should be global.
      if (!tlb.global && ((tlb.hi & TLBHI_PIDMASK) !== entryHiPID)) {
        continue;
      }

      if (kDebugTLB) {
        logger.log('TLB Probe. EntryHi:' + toString32(entryHi) + '. Found matching TLB entry - ' + toString8(i));
      }
      this.setControlU32(cpu0reg.controlIndex, i);
      return;
    }

    if (kDebugTLB) {
      logger.log('TLB Probe. EntryHi:' + toString32(entryHi) + ". Didn't find matching entry");
    }
    this.setControlU32(cpu0reg.controlIndex, TLBINX_PROBE);
  }

  invalidateTLBCache() {
    this.tlbCacheTags.fill(-1);
    this.tlbReadTags.fill(-1);
    this.tlbWriteTags.fill(-1);
  }

  invalidateTLBPagePair(evenPage) {
    const evenSlot = tlbCacheSlot(evenPage);
    const oddSlot = evenSlot ^ 1;
    this.tlbCacheTags[evenSlot] = -1;
    this.tlbCacheTags[oddSlot] = -1;
    this.tlbReadTags[evenSlot] = -1;
    this.tlbReadTags[oddSlot] = -1;
    this.tlbWriteTags[evenSlot] = -1;
    this.tlbWriteTags[oddSlot] = -1;
  }

  // Include the current ASID even for global matches: a different ASID
  // could select an earlier non-global entry. currentASID is kept in sync
  // with EntryHi writes so tlbCacheTag avoids a controlRegU32 load and mask
  // on every mapped memory access.
  tlbCacheTag(page) {
    return (page << 8) | this.currentASID;
  }

  tlbFindEntry(address) {
    const page = address >>> 12;
    const slot = tlbCacheSlot(page);
    const tag = this.tlbCacheTag(page);
    if (this.tlbCacheTags[slot] === tag) {
      return this.tlbCacheEntries[slot];
    }
    return this.tlbCacheMiss(address, page, slot, tag);
  }

  tlbCacheMiss(address, page, slot, tag) {
    const entry = this.tlbFindEntryUncached(address, tag & TLBHI_PIDMASK32);
    this.tlbCacheEntries[slot] = entry;
    this.tlbCacheTags[slot] = tag;
    if (entry) {
      const odd = address & entry.checkbit;
      const entryLo = odd ? entry.pfno : entry.pfne;
      if (entryLo & TLBLO_V) {
        this.tlbPhysPages[slot] = (odd ? entry.physOdd : entry.physEven) | ((page << 12) & entry.offsetMask);
        this.tlbReadTags[slot] = tag;
        this.tlbWriteTags[slot] = (entryLo & TLBLO_D) ? tag : -1;
        return entry;
      }
    }
    this.tlbReadTags[slot] = -1;
    this.tlbWriteTags[slot] = -1;
    return entry;
  }

  tlbFindEntryUncached(address, asid = this.currentASID) {
    // Preserve the first matching entry, including invalid/read-only pages;
    // the translation helpers below perform the access-specific fault checks.
    for (let i = 0; i < 32; ++i) {
      const tlb = this.tlbEntries[i];
      if (!tlb.matches32Bit || (address & tlb.vpnMask32) !== tlb.vpnBits32) {
        continue;
      }
      if (!tlb.global && tlb.asid !== asid) {
        continue;
      }
      return tlb;
    }

    return null;
  }

  // Non-faulting translation for debugger and speculative trace validation
  // callers. Returns null instead of raising a TLB exception on misses.
  tryTranslateRead(address) {
    const page = address >>> 12;
    const slot = tlbCacheSlot(page);
    const tag = this.tlbCacheTag(page);
    if (this.tlbReadTags[slot] === tag) {
      return this.tlbPhysPages[slot] | (address & 0xfff);
    }
    const tlb = this.tlbFindEntry(address);
    if (!tlb) {
      return null;
    }

    const odd = address & tlb.checkbit;
    const entryLo = odd ? tlb.pfno : tlb.pfne;
    if ((entryLo & TLBLO_V) === 0) {
      return null;
    }

    const phys = odd ? tlb.physOdd : tlb.physEven;
    const offset = address & tlb.offsetMask;
    return phys | offset;
  }

  translateReadInternal(address) {
    return this.tryTranslateRead(address) ?? 0;
  }

  // Speculative trace validation must not raise exceptions or read devices.
  // If a later instruction is unmapped, fall back to interpretation so the
  // fault occurs at its actual PC, after the preceding instructions execute.
  readInstructionForValidation(address) {
    if (address & 3) {
      return null;
    }
    let physical;
    if (address >= 0x80000000 && address < 0xc0000000) {
      physical = address & 0x1fffffff;
    } else {
      const translated = this.tryTranslateRead(address);
      if (translated === null) {
        return null;
      }
      physical = translated >>> 0;
    }
    const ram = this.hardware.ram.dataView;
    if (physical > ram.byteLength - 4) {
      return null;
    }
    return ram.getUint32(physical);
  }

  // Non-throwing interpreter instruction fetch. Returns the unsigned 32-bit
  // instruction word (>= 0), or -1 after raising AdEL or TLBL (UT_VEC/E_VEC).
  fetchInstruction(signedPC) {
    const phys = signedPC ^ kKseg0SignBit;
    if ((phys & kKseg0AlignedWordMask) === 0) {
      return this.ramDV.getUint32(phys, false);
    }
    return this.fetchInstructionSlow(signedPC >>> 0);
  }

  fetchInstructionSlow(address) {
    if ((address & 3) === 0 && (address & 0xc0000000) !== (0x80000000 | 0)) {
      const page = address >>> 12;
      const slot = tlbCacheSlot(page);
      const tag = this.tlbCacheTag(page);
      if (this.tlbReadTags[slot] === tag) {
        return this.ramDV.getUint32((this.tlbPhysPages[slot] | (address & 0xfff)) & 0x007fffff, false);
      }
      return this.fetchInstructionTLBMiss(address);
    }
    return this.fetchInstructionUnmappedOrUnaligned(address);
  }

  fetchInstructionTLBMiss(address) {
    const tlb = this.tlbFindEntry(address);
    if (!tlb) {
      this.raiseTLBException(UT_VEC, cpu0reg.causeExcCodeTLBL, address);
      return -1;
    }
    const odd = address & tlb.checkbit;
    const entryLo = odd ? tlb.pfno : tlb.pfne;
    if ((entryLo & TLBLO_V) === 0) {
      this.raiseTLBException(E_VEC, cpu0reg.causeExcCodeTLBL, address);
      return -1;
    }
    const phys = (odd ? tlb.physOdd : tlb.physEven) | (address & tlb.offsetMask);
    return this.ramDV.getUint32(phys & 0x007fffff, false);
  }

  fetchInstructionUnmappedOrUnaligned(address) {
    if (address & 3) {
      this.raiseAdELException(address);
      return -1;
    }
    return this.hardware.memMap.getMemoryHandler(address).readU32(address) >>> 0;
  }

  // Intentionally inline the tlbReadTags fast-path check here rather than
  // delegating to `this.tryTranslateRead(address) ?? this.translateReadSlow(address)`:
  // 1. Warm reads (~98% of mapped loads) avoid an extra method call and null check.
  // 2. Cold misses and TLBL faults go straight to translateReadSlow and call
  //    tlbFindEntry only once instead of scanning in tryTranslateRead and
  //    then scanning a second time in translateReadSlow.
  translateRead(address) {
    const page = address >>> 12;
    const slot = tlbCacheSlot(page);
    const tag = this.tlbCacheTag(page);
    if (this.tlbReadTags[slot] === tag) {
      return this.tlbPhysPages[slot] | (address & 0xfff);
    }
    return this.translateReadSlow(address);
  }

  translateReadSlow(address) {
    // Handles cold valid hits (populating tlbReadTags/tlbPhysPages via
    // tlbFindEntry) as well as UT_VEC/E_VEC TLBL faults in a single lookup.
    const tlb = this.tlbFindEntry(address);
    if (!tlb) {
      this.raiseTLBException(UT_VEC, cpu0reg.causeExcCodeTLBL, address);
      throw new EmulatedException('TLBL UT_VEC');
    }

    const odd = address & tlb.checkbit;
    const entryLo = odd ? tlb.pfno : tlb.pfne;
    if ((entryLo & TLBLO_V) === 0) {
      this.raiseTLBException(E_VEC, cpu0reg.causeExcCodeTLBL, address);
      throw new EmulatedException('TLBL E_VEC');
    }

    const phys = odd ? tlb.physOdd : tlb.physEven;
    const offset = address & tlb.offsetMask;
    return phys | offset;
  }

  // Keep the tlbWriteTags fast-path check inline on the hot store path;
  // cold hits and TLBS/Mod faults are handled in translateWriteSlow.
  translateWrite(address) {
    const page = address >>> 12;
    const slot = tlbCacheSlot(page);
    const tag = this.tlbCacheTag(page);
    if (this.tlbWriteTags[slot] === tag) {
      return this.tlbPhysPages[slot] | (address & 0xfff);
    }
    return this.translateWriteSlow(address);
  }

  translateWriteSlow(address) {
    const tlb = this.tlbFindEntry(address);
    if (!tlb) {
      this.raiseTLBException(UT_VEC, cpu0reg.causeExcCodeTLBS, address);
      throw new EmulatedException('TLBS UT_VEC');
    }

    const odd = address & tlb.checkbit;
    const entryLo = odd ? tlb.pfno : tlb.pfne;
    if ((entryLo & TLBLO_V) === 0) {
      this.raiseTLBException(E_VEC, cpu0reg.causeExcCodeTLBS, address);
      throw new EmulatedException('TLBS E_VEC');
    }
    if ((entryLo & TLBLO_D) === 0) {
      this.raiseTLBException(E_VEC, cpu0reg.causeExcCodeMod, address);
      throw new EmulatedException('Mod E_VEC');
    }

    const phys = odd ? tlb.physOdd : tlb.physEven;
    const offset = address & tlb.offsetMask;
    return phys | offset;
  }

  unalignedLoad(address) {
    this.raiseAdELException(address);
    throw new EmulatedException('AdEL load');
  }

  unalignedStore(address) {
    this.raiseAdESException(address);
    throw new EmulatedException('AdES store');
  }

  execBreakpoint() {
    // NB: throw here so that we don't execute the op.
    throw new BreakpointException();
  }

  execSLL(rd, rt, sa) { this.setRegS32Extend(rd, this.getRegS32Lo(rt) << sa); }
  execSRL(rd, rt, sa) { this.setRegS32Extend(rd, this.getRegU32Lo(rt) >>> sa); }
  execSRA(rd, rt, sa) {
    // Shift the full register before truncating to a word. In particular,
    // non-sign-extended inputs contribute bits from the high word.
    const lo = this.getRegU32Lo(rt);
    const result = sa === 0 ? lo : (lo >>> sa) | (this.gprU32[rt * 2 + 1] << (32 - sa));
    this.setRegS32Extend(rd, result);
  }
  execSLLV(rd, rt, rs) { this.execSLL(rd, rt, this.getRegS32Lo(rs) & 0x1f); }
  execSRLV(rd, rt, rs) { this.execSRL(rd, rt, this.getRegS32Lo(rs) & 0x1f); }
  execSRAV(rd, rt, rs) { this.execSRA(rd, rt, this.getRegS32Lo(rs) & 0x1f); }
  // Read the shift before any aliased write. Shared helpers accept 0..63.
  execDSLLV(rd, rt, rs) {
    this.execDSLL(rd, rt, this.getRegU32Lo(rs) & 63);
  }
  execDSRLV(rd, rt, rs) {
    this.execDSRL(rd, rt, this.getRegU32Lo(rs) & 63);
  }
  execDSRAV(rd, rt, rs) {
    this.execDSRA(rd, rt, this.getRegU32Lo(rs) & 63);
  }
  execDSLL(rd, rt, sa) {
    const sourceLo = this.gprU32[rt * 2];
    const sourceHi = this.gprU32[rt * 2 + 1];
    let lo;
    let hi;
    if (sa === 0) {
      lo = sourceLo;
      hi = sourceHi;
    } else if (sa < 32) {
      lo = sourceLo << sa;
      hi = (sourceHi << sa) | (sourceLo >>> (32 - sa));
    } else {
      lo = 0;
      hi = sourceLo << (sa - 32);
    }
    this.setRegS64LoHi(rd, lo, hi);
  }
  execDSRL(rd, rt, sa) {
    const sourceLo = this.gprU32[rt * 2];
    const sourceHi = this.gprU32[rt * 2 + 1];
    let lo;
    let hi;
    if (sa === 0) {
      lo = sourceLo;
      hi = sourceHi;
    } else if (sa < 32) {
      lo = (sourceLo >>> sa) | (sourceHi << (32 - sa));
      hi = sourceHi >>> sa;
    } else {
      lo = sourceHi >>> (sa - 32);
      hi = 0;
    }
    this.setRegS64LoHi(rd, lo, hi);
  }
  execDSRA(rd, rt, sa) {
    const sourceLo = this.gprU32[rt * 2];
    const sourceHi = this.gprS32[rt * 2 + 1];
    let lo;
    let hi;
    if (sa === 0) {
      lo = sourceLo;
      hi = sourceHi;
    } else if (sa < 32) {
      lo = (sourceLo >>> sa) | (sourceHi << (32 - sa));
      hi = sourceHi >> sa;
    } else {
      lo = sourceHi >> (sa - 32);
      hi = sourceHi >> 31;
    }
    this.setRegS64LoHi(rd, lo, hi);
  }
  execDSLL32(rd, rt, sa) {
    const lo = 0;
    const hi = this.getRegU32Lo(rt) << sa;
    this.setRegS64LoHi(rd, lo, hi);
  }
  execDSRL32(rd, rt, sa) {
    const lo = this.gprU32[rt * 2 + 1] >>> sa;
    const hi = 0;
    this.setRegS64LoHi(rd, lo, hi);
  }
  execDSRA32(rd, rt, sa) {
    const sourceHi = this.gprS32[rt * 2 + 1];
    const lo = sourceHi >> sa;
    const hi = sourceHi >> 31;
    this.setRegS64LoHi(rd, lo, hi);
  }

  execRESERVED(copIdx) { this.raiseRESERVEDException(copIdx); }
  execSYSCALL() { this.raiseSYSCALLException(); }
  execBREAK() { this.raiseBREAKException(); }
  execSYNC() { /* no-op */ }

  // Copy HI/LO as two words to avoid BigInt conversions during context saves/restores.
  execMFHI(rd) { this.setRegS64LoHi(rd, this.multHiS32[0], this.multHiS32[1]); }
  execMFLO(rd) { this.setRegS64LoHi(rd, this.multLoS32[0], this.multLoS32[1]); }
  execMTHI(rs) { this.setMultHiS64LoHi(this.gprS32[rs * 2], this.gprS32[rs * 2 + 1]); }
  execMTLO(rs) { this.setMultLoS64LoHi(this.gprS32[rs * 2], this.gprS32[rs * 2 + 1]); }

  execMULT(rt, rs) {
    // The VR4300 has unusual asymmetric operand widths for MULT: rs uses the
    // full signed 64-bit value while rt is truncated to a signed 35-bit value.
    const lhs = this.getRegS64(rs);
    const rhs = BigInt.asIntN(35, this.getRegU64(rt));
    const result = BigInt.asIntN(64, lhs * rhs);
    this.setMultLoS32Extend(result & u32MaxBigInt);
    this.setMultHiS32Extend(result >> 32n);
  }

  execDMULT(rt, rs) {
    const result = this.getRegS64(rs) * this.getRegS64(rt);
    this.setMultLoS64(result & u64Max);
    this.setMultHiS64(result >> 64n);
  }

  execMULTU(rt, rs) {
    const s = this.getRegU32Lo(rs);
    const t = this.getRegU32Lo(rt);
    const sl = s & 0xffff;
    const sh = s >>> 16;
    const tl = t & 0xffff;
    const th = t >>> 16;
    // All partial products/sums fit exactly in a Number (at most 34 bits).
    const lowProduct = sl * tl;
    const middle = sh * tl + sl * th + (lowProduct >>> 16);
    const lo = Math.imul(s, t);
    const hi = (sh * th + Math.floor(middle / 65536)) | 0;
    this.setMultLoS64LoHi(lo, lo >> 31);
    this.setMultHiS64LoHi(hi, hi >> 31);
  }

  execDMULTU(rt, rs) {
    const result = this.getRegU64(rs) * this.getRegU64(rt);
    this.setMultLoU64(result & u64Max);
    this.setMultHiU64(result >> 64n);
  }

  execDIV(rt, rs) {
    const dividend = this.getRegS32Lo(rs);
    const divisor = this.getRegS32Lo(rt);
    const lo = divisor ? (dividend / divisor) | 0 : dividend < 0 ? 1 : -1;
    const hi = divisor ? dividend % divisor : dividend;
    this.setMultLoS64LoHi(lo, lo >> 31);
    this.setMultHiS64LoHi(hi, hi >> 31);
  }

  execDDIV(rt, rs) {
    const divisor = this.getRegS64(rt);
    const dividend = this.getRegS64(rs);

    let lo;
    let hi;
    if (divisor) {
      lo = dividend / divisor;
      hi = dividend % divisor;
    } else {
      lo = dividend < 0 ? 1n : -1n;
      hi = dividend;
    }
    this.setMultLoS64(lo);
    this.setMultHiS64(hi);
  }

  execDIVU(rt, rs) {
    const dividend = this.getRegU32Lo(rs);
    const divisor = this.getRegU32Lo(rt);
    const lo = divisor ? (dividend / divisor) | 0 : -1;
    const hi = divisor ? dividend % divisor : dividend;
    this.setMultLoS64LoHi(lo, lo >> 31);
    this.setMultHiS64LoHi(hi, hi >> 31);
  }

  execDDIVU(rt, rs) {
    const divisor = this.getRegU64(rt);
    const dividend = this.getRegU64(rs);

    let lo;
    let hi;
    if (divisor) {
      lo = dividend / divisor;
      hi = dividend % divisor;
    } else {
      lo = -1n;
      hi = dividend;
    }
    this.setMultLoU64(lo);
    this.setMultHiU64(hi);
  }

  execADD(rd, rt, rs) {
    const s = this.getRegS32Lo(rs);
    const t = this.getRegS32Lo(rt);
    const result = s + t;
    if (s32CheckAddOverflow(s, t, result)) {
      this.raiseOverflowException();
      return;
    }
    this.setRegS32Extend(rd, result);
  }

  execDADD(rd, rt, rs) {
    const s = this.getRegS64(rs);
    const t = this.getRegS64(rt);
    const result = s + t;
    if (s64CheckAddOverflow(s, t, result)) {
      this.raiseOverflowException();
      return;
    }
    this.setRegU64(rd, result);
  }

  execADDU(rd, rt, rs) {
    const s = this.getRegS32Lo(rs);
    const t = this.getRegS32Lo(rt);
    const result = s + t;
    this.setRegS32Extend(rd, result);
  }

  execDADDU(rd, rt, rs) {
    const sl = this.gprU32[rs * 2];
    const tl = this.gprU32[rt * 2];
    const lo = sl + tl >>> 0;
    const hi = this.gprS32[rs * 2 + 1] + this.gprS32[rt * 2 + 1] + (lo < sl ? 1 : 0);
    this.setRegS64LoHi(rd, lo, hi);
  }

  execSUB(rd, rt, rs) {
    const s = this.getRegS32Lo(rs);
    const t = this.getRegS32Lo(rt);
    const result = s - t;
    if (s32CheckSubOverflow(s, t, result)) {
      this.raiseOverflowException();
      return;
    }
    this.setRegS32Extend(rd, result);
  }

  execDSUB(rd, rt, rs) {
    const s = this.getRegS64(rs);
    const t = this.getRegS64(rt);
    const result = s - t;
    if (s64CheckSubOverflow(s, t, result)) {
      this.raiseOverflowException();
      return;
    }
    this.setRegU64(rd, result);
  }

  execSUBU(rd, rt, rs) {
    const s = this.getRegS32Lo(rs);
    const t = this.getRegS32Lo(rt);
    const result = s - t;
    this.setRegS32Extend(rd, result);
  }

  execDSUBU(rd, rt, rs) {
    const sl = this.gprU32[rs * 2];
    const tl = this.gprU32[rt * 2];
    const lo = sl - tl;
    const hi = this.gprS32[rs * 2 + 1] - this.gprS32[rt * 2 + 1] - (sl < tl ? 1 : 0);
    this.setRegS64LoHi(rd, lo, hi);
  }

  // Bitwise operations act independently on the two words, avoiding BigInt
  // conversions. Both words are computed before writing an aliased rd.
  execAND(rd, rt, rs) {
    const r = this.gprS32;
    const lo = r[rs * 2] & r[rt * 2];
    const hi = r[rs * 2 + 1] & r[rt * 2 + 1];
    this.setRegS64LoHi(rd, lo, hi);
  }
  execOR(rd, rt, rs) {
    const r = this.gprS32;
    const lo = r[rs * 2] | r[rt * 2];
    const hi = r[rs * 2 + 1] | r[rt * 2 + 1];
    this.setRegS64LoHi(rd, lo, hi);
  }
  execXOR(rd, rt, rs) {
    const r = this.gprS32;
    const lo = r[rs * 2] ^ r[rt * 2];
    const hi = r[rs * 2 + 1] ^ r[rt * 2 + 1];
    this.setRegS64LoHi(rd, lo, hi);
  }
  execNOR(rd, rt, rs) {
    const r = this.gprS32;
    const lo = ~(r[rs * 2] | r[rt * 2]);
    const hi = ~(r[rs * 2 + 1] | r[rt * 2 + 1]);
    this.setRegS64LoHi(rd, lo, hi);
  }

  execSLT(rd, rt, rs) {
    const sh = this.gprS32[rs * 2 + 1];
    const th = this.gprS32[rt * 2 + 1];
    this.setRegU32Extend(rd, (sh === th ? this.gprU32[rs * 2] < this.gprU32[rt * 2] : sh < th) ? 1 : 0);
  }

  execSLTU(rd, rt, rs) {
    const sh = this.gprU32[rs * 2 + 1];
    const th = this.gprU32[rt * 2 + 1];
    this.setRegU32Extend(rd, (sh === th ? this.gprU32[rs * 2] < this.gprU32[rt * 2] : sh < th) ? 1 : 0);
  }

  execADDI(rt, rs, imms) {
    const s = this.getRegS32Lo(rs);
    const result = s + imms;
    if (s32CheckAddOverflow(s, imms, result)) {
      this.raiseOverflowException();
      return;
    }
    this.setRegS32Extend(rt, result);
  }

  execDADDI(rt, rs, imms) {
    const s = this.getRegS64(rs);
    const imm = BigInt(imms);
    const result = s + imm;
    if (s64CheckAddOverflow(s, imm, result)) {
      this.raiseOverflowException();
      return;
    }
    this.setRegU64(rt, result);
  }

  execADDIU(rt, rs, imms) { this.setRegS32Extend(rt, this.getRegS32Lo(rs) + imms); }
  execDADDIU(rt, rs, imm) {
    const sl = this.gprU32[rs * 2];
    const lo = sl + imm >>> 0;
    const hi = this.gprS32[rs * 2 + 1] + (imm >> 31) + (lo < sl ? 1 : 0);
    this.setRegS64LoHi(rt, lo, hi);
  }

  execSLTI(rt, rs, imm) {
    const sh = this.gprS32[rs * 2 + 1];
    const th = imm >> 31;
    this.setRegU32Extend(rt, (sh === th ? this.gprU32[rs * 2] < imm >>> 0 : sh < th) ? 1 : 0);
  }
  execSLTIU(rt, rs, imm) {
    const sh = this.gprU32[rs * 2 + 1];
    const th = imm >> 31 >>> 0;
    this.setRegU32Extend(rt, (sh === th ? this.gprU32[rs * 2] < imm >>> 0 : sh < th) ? 1 : 0);
  }

  execANDI(rt, rs, imm) { this.setRegU32Extend(rt, this.getRegU32Lo(rs) & imm); }
  execORI(rt, rs, imm) {
    const lo = this.getRegU32Lo(rs) | imm;
    const hi = this.gprS32[rs * 2 + 1];
    this.setRegS64LoHi(rt, lo, hi);
  }
  execXORI(rt, rs, imm) {
    const lo = this.getRegU32Lo(rs) ^ imm;
    const hi = this.gprS32[rs * 2 + 1];
    this.setRegS64LoHi(rt, lo, hi);
  }
  execLUI(rt, imm) { this.setRegS32Extend(rt, imm << 16); }

  // Helpers for load and store instructions.
  addrS32(base, imms) { return (this.gprS32[base * 2] + imms) | 0; }
  addrU32(base, imms) { return (this.gprS32[base * 2] + imms) >>> 0; }

  calcDebuggerAddress(inst) {
    return this.addrS32(base(inst), imms(inst));
  }

  execLB(rt, base, imms) {
    const value = memaccess.loadS8fast((this.gprS32[base * 2] + imms) | 0);
    this.setRegS32Extend(rt, value);
  }

  execLBU(rt, base, imms) {
    const value = memaccess.loadU8fast((this.gprS32[base * 2] + imms) | 0);
    this.setRegU32Extend(rt, value);
  }

  execLH(rt, base, imms) {
    const value = memaccess.loadS16fast((this.gprS32[base * 2] + imms) | 0);
    this.setRegS32Extend(rt, value);
  }

  execLHU(rt, base, imms) {
    const value = memaccess.loadU16fast((this.gprS32[base * 2] + imms) | 0);
    this.setRegU32Extend(rt, value);
  }

  execLW(rt, base, imms) {
    const value = memaccess.loadS32fast((this.gprS32[base * 2] + imms) | 0);

    // TODO: check if SF2049 requires LW to R0 to be ignored.
    // This is redundant right now because we also force R0 to zero in runImpl.
    if (rt == 0) {
      console.log("LW to register 0");
      return;
    }
    this.setRegS32Extend(rt, value);
  }

  execLWU(rt, base, imms) {
    const value = memaccess.loadU32fast((this.gprS32[base * 2] + imms) | 0);
    this.setRegU32Extend(rt, value);
  }

  execLD(rt, base, imms) {
    const addr = (this.gprS32[base * 2] + imms) | 0;
    if ((addr & 7) === 0 && addr < memaccess.kKseg0RamEndS32) {
      // Copy aligned KSEG0 RAM directly into the two register words. Going
      // through BigInt is expensive in context-save/restore loops.
      const phys = addr ^ kKseg0SignBit;
      const hi = this.ramDV.getInt32(phys, false);
      const lo = this.ramDV.getInt32(phys + 4, false);
      this.setRegS64LoHi(rt, lo, hi);
    } else {
      // Keep translation, alignment exceptions and device accesses atomic.
      this.setRegU64(rt, memaccess.loadU64fast(addr));
    }
  }

  execLWL(rt, base, imms) {
    const addr = this.addrU32(base, imms);
    const mem = memaccess.loadU32fast((addr & ~3) >>> 0);
    const shift = 8 * (addr & 3);

    this.setRegS32ExtendMasked(rt, mem << shift, u32Max << shift);
  }

  execLWR(rt, base, imms) {
    const addr = this.addrU32(base, imms);
    const mem = memaccess.loadU32fast((addr & ~3) >>> 0);
    const shift = 8 * (3 - (addr & 3));

    this.setRegS32ExtendMasked(rt, mem >>> shift, u32Max >>> shift);
  }

  execLDL(rt, base, imms) {
    const addr = this.addrU32(base, imms);
    const shift = BigInt(8 * (addr & 7));
    const mem = memaccess.loadU64fast((addr & ~7) >>> 0);

    this.setRegU64Masked(rt, (mem << shift) & u64Max, (u64Max << shift) & u64Max);
  }

  execLDR(rt, base, imms) {
    const addr = this.addrU32(base, imms);
    const shift = BigInt(8 * (7 - (addr & 7)));
    const mem = memaccess.loadU64fast((addr & ~7) >>> 0);

    this.setRegU64Masked(rt, mem >> shift, u64Max >> shift);
  }

  execLWC1(rt, base, imms) {
    if (!this.checkCopXUsable(1)) {
      return;
    }
    this.execLWC1Unchecked(rt, base, imms);
  }

  // Caller must have established that COP1 is usable.
  execLWC1Unchecked(rt, base, imms) {
    const addr = (this.gprS32[base * 2] + imms) | 0;
    const phys = addr ^ kKseg0SignBit;
    const v = (phys & kKseg0AlignedWordMask) === 0 ? this.ramDV.getInt32(phys, false) : memaccess.loadS32fast(addr);
    cpu1.regS32[cpu1.regIdx32_cop[rt]] = v;
  }

  execLWC2(rt, base, imms) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.unimplemented(this.pc, 'LWC2');
  }

  execLDC1(rt, base, imms) {
    if (!this.checkCopXUsable(1)) {
      return;
    }
    this.execLDC1Unchecked(rt, base, imms);
  }

  // Caller must have established that COP1 is usable.
  execLDC1Unchecked(rt, base, imms) {
    const addr = (this.gprS32[base * 2] + imms) | 0;
    const regIdx = cpu1.regIdx64_cop[rt];
    if ((addr & 7) === 0 && addr < memaccess.kKseg0RamEndS32) {
      const phys = addr ^ kKseg0SignBit;
      const hi = this.ramDV.getInt32(phys, false);
      const lo = this.ramDV.getInt32(phys + 4, false);
      cpu1.regS32[regIdx * 2] = lo;
      cpu1.regS32[regIdx * 2 + 1] = hi;
    } else {
      cpu1.regU64[regIdx] = memaccess.loadU64fast(addr);
    }
  }

  execLDC2(rt, base, imms) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.unimplemented(this.pc, 'LDC2');
  }

  execSB(rt, base, imms) {
    memaccess.store8fast((this.gprS32[base * 2] + imms) | 0, this.gprS32[rt * 2] /*& 0xff*/);
  }
  execSH(rt, base, imms) {
    memaccess.store16fast((this.gprS32[base * 2] + imms) | 0, this.gprS32[rt * 2] /*& 0xffff*/);
  }
  execSW(rt, base, imms) {
    memaccess.store32fast((this.gprS32[base * 2] + imms) | 0, this.gprS32[rt * 2]);
  }
  execSD(rt, base, imms) {
    const addr = (this.gprS32[base * 2] + imms) | 0;
    if ((addr & 7) === 0 && addr < memaccess.kKseg0RamEndS32) {
      const phys = addr ^ kKseg0SignBit;
      this.ramDV.setInt32(phys, this.gprS32[rt * 2 + 1], false);
      this.ramDV.setInt32(phys + 4, this.gprS32[rt * 2], false);
    } else {
      memaccess.store64fast(addr, this.getRegU64(rt));
    }
  }

  execSWL(rt, base, imms) {
    const addr = this.addrU32(base, imms);
    const shift = 8 * (addr & 3);
    const reg = this.getRegU32Lo(rt);

    memaccess.store32masked(addr, reg >>> shift, u32Max >>> shift);
  }

  execSWR(rt, base, imms) {
    const addr = this.addrU32(base, imms);
    const shift = 8 * (3 - (addr & 3));
    const reg = this.getRegU32Lo(rt);

    memaccess.store32masked(addr, reg << shift, u32Max << shift);
  }

  execSDL(rt, base, imms) {
    const addr = this.addrU32(base, imms);
    const shift = BigInt(8 * (addr & 7));
    const reg = this.getRegU64(rt);

    memaccess.store64masked(addr, reg >> shift, u64Max >> shift);
  }

  execSDR(rt, base, imms) {
    const addr = this.addrU32(base, imms);
    const reg = this.getRegU64(rt);
    const shift = BigInt(8 * (7 - (addr & 7)));

    memaccess.store64masked(addr, (reg << shift) & u64Max, (u64Max << shift) & u64Max);
  }

  execSWC1(rt, base, imms) {
    if (!this.checkCopXUsable(1)) {
      return;
    }
    this.execSWC1Unchecked(rt, base, imms);
  }

  // Caller must have established that COP1 is usable.
  execSWC1Unchecked(rt, base, imms) {
    const addr = (this.gprS32[base * 2] + imms) | 0;
    const phys = addr ^ kKseg0SignBit;
    const v = cpu1.regS32[cpu1.regIdx32_cop[rt]];
    if ((phys & kKseg0AlignedWordMask) === 0) {
      this.ramDV.setInt32(phys, v, false);
    } else {
      memaccess.store32fast(addr, v);
    }
  }

  execSWC2(rt, base, imms) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.unimplemented(this.pc, 'SWC2');
  }

  execSDC1(rt, base, imms) {
    if (!this.checkCopXUsable(1)) {
      return;
    }
    this.execSDC1Unchecked(rt, base, imms);
  }

  // Caller must have established that COP1 is usable.
  execSDC1Unchecked(rt, base, imms) {
    const addr = (this.gprS32[base * 2] + imms) | 0;
    const regIdx = cpu1.regIdx64_cop[rt];
    if ((addr & 7) === 0 && addr < memaccess.kKseg0RamEndS32) {
      const phys = addr ^ kKseg0SignBit;
      this.ramDV.setInt32(phys, cpu1.regS32[regIdx * 2 + 1], false);
      this.ramDV.setInt32(phys + 4, cpu1.regS32[regIdx * 2], false);
    } else {
      memaccess.store64fast(addr, cpu1.regU64[regIdx]);
    }
  }

  execSDC2(rt, base, imms) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.unimplemented(this.pc, 'SDC2');
  }

  execLL(rt, base, imms) {
    const addr = this.addrS32(base, imms);
    this.setControlU32(cpu0reg.controlLLAddr, makeLLAddr(this.physicalAddressForLoad(addr)));
    this.setRegS32Extend(rt, memaccess.loadS32fast(addr));
    this.llBit = 1;
  }

  execLLD(rt, base, imms) {
    const addr = this.addrS32(base, imms);
    this.setControlU32(cpu0reg.controlLLAddr, makeLLAddr(this.physicalAddressForLoad(addr)));
    this.setRegU64(rt, memaccess.loadU64fast(addr));
    this.llBit = 1;
  }

  physicalAddressForLoad(address) {
    const uAddress = address >>> 0;
    if (uAddress >= 0x8000_0000 && uAddress < 0xc000_0000) {
      return physicalAddress(uAddress);
    }
    return this.translateRead(address);
  }

  execSC(rt, base, imms) {
    let result = 0;
    if (this.llBit) {
      memaccess.store32fast(this.addrS32(base, imms), this.getRegS32Lo(rt));
      this.llBit = 0;
      result = 1;
    }
    this.setRegU32Extend(rt, result);
  }

  execSCD(rt, base, imms) {
    let result = 0;
    if (this.llBit) {
      memaccess.store64fast(this.addrS32(base, imms), this.getRegU64(rt));
      this.llBit = 0;
      result = 1;
    }
    this.setRegU32Extend(rt, result);
  }

  execCACHE(rt, base, imms) {
    if (!this.ignoreCacheOp(rt)) {
      const address = this.addrU32(base, imms);
      if (rt === 0) {
        this.hardware.fragmentCache.invalidateIndex(address);
      } else {
        this.hardware.fragmentCache.invalidateEntry(address);
      }
    }
  }

  ignoreCacheOp(cacheOp) {
    return ignoreCacheOp(cacheOp);
  }

  execTGE(rt, rs) { this.maybeRaiseTRAPException(this.getRegS64(rs) >= this.getRegS64(rt)); }
  execTGEU(rt, rs) { this.maybeRaiseTRAPException(this.getRegU64(rs) >= this.getRegU64(rt)); }
  execTLT(rt, rs) { this.maybeRaiseTRAPException(this.getRegS64(rs) < this.getRegS64(rt)); }
  execTLTU(rt, rs) { this.maybeRaiseTRAPException(this.getRegU64(rs) < this.getRegU64(rt)); }
  execTEQ(rt, rs) { this.maybeRaiseTRAPException(this.getRegS64(rs) == this.getRegS64(rt)); }
  execTNE(rt, rs) { this.maybeRaiseTRAPException(this.getRegS64(rs) != this.getRegS64(rt)); }

  execTGEI(rs, imms) { this.maybeRaiseTRAPException(this.getRegS64(rs) >= BigInt(imms)); }
  execTGEIU(rs, imms) { this.maybeRaiseTRAPException(this.getRegU64(rs) >= BigInt.asUintN(64, BigInt(imms))); }
  execTLTI(rs, imms) { this.maybeRaiseTRAPException(this.getRegS64(rs) < BigInt(imms)); }
  execTLTIU(rs, imms) { this.maybeRaiseTRAPException(this.getRegU64(rs) < BigInt.asUintN(64, BigInt(imms))); }
  execTEQI(rs, imms) { this.maybeRaiseTRAPException(this.getRegS64(rs) == BigInt(imms)); }
  execTNEI(rs, imms) { this.maybeRaiseTRAPException(this.getRegS64(rs) != BigInt(imms)); }

  execJ(address) {
    if (kSpeedHackEnabled && address === this.pc) {
      this.speedHack(true);
    }
    this.jump(address);
  }
  execJR(rs) { this.jump(this.getRegU32Lo(rs)); }
  execJAL(address) {
    this.setRegS32Extend(cpu0reg.RA, this.nextPC + 4);
    this.jump(address);
  }
  execJALR(rd, rs) {
    const newPC = this.getRegU32Lo(rs);
    this.setRegS32Extend(rd, this.nextPC + 4);
    this.jump(newPC);
  }

  execBEQ(rt, rs, offset) { this.conditionalBranch(this.regsEqual(rs, rt), offset, rs === rt); }

  execBNE(rt, rs, offset) { this.conditionalBranch(!this.regsEqual(rs, rt), offset); }
  execBEQL(rt, rs, offset) { this.conditionalBranchLikely(this.regsEqual(rs, rt), offset, rs === rt); }
  execBNEL(rt, rs, offset) { this.conditionalBranchLikely(!this.regsEqual(rs, rt), offset); }

  execBGEZ(rs, offset) { this.conditionalBranch(this.getRegS32Hi(rs) >= 0, offset, rs === 0); }
  execBGTZ(rs, offset) { this.conditionalBranch(this.regIsPositive(rs), offset); }
  execBLEZ(rs, offset) { this.conditionalBranch(!this.regIsPositive(rs), offset, rs === 0); }
  execBLTZ(rs, offset) { this.conditionalBranch(this.getRegS32Hi(rs) < 0, offset); }

  execBGEZL(rs, offset) { this.conditionalBranchLikely(this.getRegS32Hi(rs) >= 0, offset, rs === 0); }
  execBGTZL(rs, offset) { this.conditionalBranchLikely(this.regIsPositive(rs), offset); }
  execBLEZL(rs, offset) { this.conditionalBranchLikely(!this.regIsPositive(rs), offset, rs === 0); }
  execBLTZL(rs, offset) { this.conditionalBranchLikely(this.getRegS32Hi(rs) < 0, offset); }

  execBLTZAL(rs, offset) {
    const cond = this.getRegS32Hi(rs) < 0;
    this.setRegS32Extend(cpu0reg.RA, this.nextPC + 4);
    this.conditionalBranch(cond, offset, false, false);
  }

  execBGEZAL(rs, offset) {
    const cond = this.getRegS32Hi(rs) >= 0;
    this.setRegS32Extend(cpu0reg.RA, this.nextPC + 4);
    this.conditionalBranch(cond, offset, false, false);
  }

  execBLTZALL(rs, offset) {
    const cond = this.getRegS32Hi(rs) < 0;
    this.setRegS32Extend(cpu0reg.RA, this.nextPC + 4);
    this.conditionalBranchLikely(cond, offset, false, false);
  }

  execBGEZALL(rs, offset) {
    const cond = this.getRegS32Hi(rs) >= 0;
    this.setRegS32Extend(cpu0reg.RA, this.nextPC + 4);
    this.conditionalBranchLikely(cond, offset, false, false);
  }

  // Cop0
  execMFC0(rt, fs) {
    this.setRegS32Extend(rt, this.moveFromControl32(fs));
  }

  execDMFC0(rt, fs) {
    this.setRegU64(rt, this.moveFromControl(fs));
  }

  execMTC0(rt, fs) {
    this.moveToControl32(fs, this.getRegS32Lo(rt));
  }

  execDMTC0(rt, fs) {
    this.moveToControl(fs, this.getRegU64(rt));
  }

  execTLB(op) {
    switch (op) {
      case 0x01: this.tlbRead(); return;
      case 0x02: this.tlbWriteIndex(); return;
      case 0x06: this.tlbWriteRandom(); return;
      case 0x08: this.tlbProbe(); return;
      case 0x10: this.execRESERVED(0); return; // Obsolete RFE encoding.
      case 0x18: this.execERET(); return;
    }
    // Other reserved CO=1 functions are silent no-ops on the VR4300.
  }

  execERET() {
    if (this.getControlU32(cpu0reg.controlStatus) & SR_ERL) {
      this.nextPC = this.getControlU32(cpu0reg.controlErrorEPC);
      this.clearControlBits32(cpu0reg.controlStatus, SR_ERL);
      logger.log(`ERET from error trap - ${toString32(this.nextPC)}`);
    } else {
      this.nextPC = this.getControlU32(cpu0reg.controlEPC);
      this.clearControlBits32(cpu0reg.controlStatus, SR_EXL);
      //logger.log(`ERET from interrupt/exception ${toString32(this.nextPC)}`);
    }
    this.llBit = 0;
    // Clearing EXL/ERL can expose an interrupt that arrived while exceptions
    // were masked. Deliver it before resuming the guest, even without a new event.
    this.updateStuffToDoForInterrupts();
  }

  // Cop1
  execMFC1(rt, fs) { this.setRegS32Extend(rt, cpu1.regS32[cpu1.regIdx32_cop[fs]]); }
  execDMFC1(rt, fs) { this.setRegU64(rt, cpu1.regU64[cpu1.regIdx64_cop[fs]]); }
  execMTC1(rt, fs) { cpu1.regS32[cpu1.regIdx32_cop[fs]] = this.gprS32[rt * 2]; }
  execDMTC1(rt, fs) { cpu1.regU64[cpu1.regIdx64_cop[fs]] = this.gprS64[rt]; }

  execCFC1(rt, fs) {
    switch (fs) {
      case 0:
      case 31:
        this.setRegS32Extend(rt, cpu1.control[fs]);
        break;
    }
  }

  execCTC1(rt, fs) {
    if (fs === 31) {
      cpu1.setStatus(this.getRegU32Lo(rt));
    }
  }

  execDCFC1(rt, fs) { cpu1.DCFC1(rt, fs); }
  execDCTC1(rt, fs) { cpu1.DCTC1(fs, rt); }

  // Cop2
  execMFC2(rt) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.setRegS32Extend(rt, cpu2.getReg32());
  }

  execDMFC2(rt) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.setRegU64(rt, cpu2.getReg64());
  }

  execCFC2(rt) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.setRegS32Extend(rt, cpu2.getReg32());
  }

  execDCFC2(rt) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.raiseRESERVEDException(2);
  }

  execMTC2(rt) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    cpu2.setReg64(this.getRegU64(rt));
  }

  execDMTC2(rt) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    cpu2.setReg64(this.getRegU64(rt));
  }

  execCTC2(rt) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    cpu2.setReg64(this.getRegU64(rt));
  }

  execDCTC2(rt) {
    if (!this.checkCopXUsable(2)) {
      return;
    }
    this.raiseRESERVEDException(2);
  }

  unimplemented(pc, name) {
    n64js.warn(`${pc}: ${name} is unimplemented`)
  }
}


export class CPU2 {
  constructor(hardware) {
    // Provide state for a single 64 bit register.
    this.hardware = hardware;
    const buf = new ArrayBuffer(8);
    this.regU32 = new Uint32Array(buf);
    this.regU64 = new BigUint64Array(buf);
  }

  reset() {
    this.regU64[0] = 0n;
  }

  /**
   * Set the lower 32 bits of the register value, and sign extend.
   * @param {Number} value
   */
  setReg32(val) {
    this.regU32[0] = val;
    this.regU32[1] = val >> 31;
  }

  /**
   * Set the full 64 bits of the register value.
   * @param {BigInt} value
   */
  setReg64(val) {
    this.regU64[0] = val;
  }

  /**
   * Return the lower 32 bits of the register value.
   * @returns {Number}
   */
  getReg32() {
    return this.regU32[0];
  }

  /**
   * Return the full 64 bits of the register value.
   * @returns {BigInt}
   */
  getReg64() {
    return this.regU64[0];
  }
}

function executeUnknown(i) {
  throw `CPU: unknown op, pc: ${toString32(cpu0.pc)}, instruction: ${toString32(i)}`;
}

function executeReserved(i) {
  cpu0.execRESERVED(0);
}

/**
 * @constructor
 */
function BreakpointException() {
}

// TODO: move this somewhere central.
function physicalAddress(addr) {
  return addr & (~0xe0000000)
}

function makeLLAddr(physAddr) {
  return (physAddr >>> 4) & 0x01ff_ffff;
}

function executeCop1Reserved() {
  cpu1.raiseUnimplemented();
}

function executeBCInstr(i) {
  if (((i >>> 18) & 0x7) !== 0) {
    cpu1.raiseUnimplemented();
    return;
  }

  const condition = (i & 0x10000) !== 0;
  const likely = (i & 0x20000) !== 0;
  const cc = (cpu1.control[31] & FPCSR_C) !== 0;

  const cond = cc === condition;
  if (likely) {
    cpu0.conditionalBranchLikely(cond, offset(i));
  } else {
    cpu0.conditionalBranch(cond, offset(i));
  }
}

function validateSpecialOpTable(cases) {
  if (cases.length != 64) {
    throw "Special table is unexpected size.";
  }
  return cases;
}

const specialTable = validateSpecialOpTable([
  i => cpu0.execSLL(rd(i), rt(i), sa(i)),
  executeReserved,
  i => cpu0.execSRL(rd(i), rt(i), sa(i)),
  i => cpu0.execSRA(rd(i), rt(i), sa(i)),
  i => cpu0.execSLLV(rd(i), rt(i), rs(i)),
  executeReserved,
  i => cpu0.execSRLV(rd(i), rt(i), rs(i)),
  i => cpu0.execSRAV(rd(i), rt(i), rs(i)),

  i => cpu0.execJR(rs(i)),
  i => cpu0.execJALR(rd(i), rs(i)),
  executeReserved,
  executeReserved,
  i => cpu0.execSYSCALL(),
  i => cpu0.execBREAK(),
  executeReserved,
  i => cpu0.execSYNC(),

  i => cpu0.execMFHI(rd(i)),
  i => cpu0.execMTHI(rs(i)),
  i => cpu0.execMFLO(rd(i)),
  i => cpu0.execMTLO(rs(i)),
  i => cpu0.execDSLLV(rd(i), rt(i), rs(i)),
  executeReserved,
  i => cpu0.execDSRLV(rd(i), rt(i), rs(i)),
  i => cpu0.execDSRAV(rd(i), rt(i), rs(i)),

  i => cpu0.execMULT(rt(i), rs(i)),
  i => cpu0.execMULTU(rt(i), rs(i)),
  i => cpu0.execDIV(rt(i), rs(i)),
  i => cpu0.execDIVU(rt(i), rs(i)),
  i => cpu0.execDMULT(rt(i), rs(i)),
  i => cpu0.execDMULTU(rt(i), rs(i)),
  i => cpu0.execDDIV(rt(i), rs(i)),
  i => cpu0.execDDIVU(rt(i), rs(i)),

  i => cpu0.execADD(rd(i), rt(i), rs(i)),
  i => cpu0.execADDU(rd(i), rt(i), rs(i)),
  i => cpu0.execSUB(rd(i), rt(i), rs(i)),
  i => cpu0.execSUBU(rd(i), rt(i), rs(i)),
  i => cpu0.execAND(rd(i), rt(i), rs(i)),
  i => cpu0.execOR(rd(i), rt(i), rs(i)),
  i => cpu0.execXOR(rd(i), rt(i), rs(i)),
  i => cpu0.execNOR(rd(i), rt(i), rs(i)),

  executeReserved,
  executeReserved,
  i => cpu0.execSLT(rd(i), rt(i), rs(i)),
  i => cpu0.execSLTU(rd(i), rt(i), rs(i)),
  i => cpu0.execDADD(rd(i), rt(i), rs(i)),
  i => cpu0.execDADDU(rd(i), rt(i), rs(i)),
  i => cpu0.execDSUB(rd(i), rt(i), rs(i)),
  i => cpu0.execDSUBU(rd(i), rt(i), rs(i)),

  i => cpu0.execTGE(rt(i), rs(i)),
  i => cpu0.execTGEU(rt(i), rs(i)),
  i => cpu0.execTLT(rt(i), rs(i)),
  i => cpu0.execTLTU(rt(i), rs(i)),
  i => cpu0.execTEQ(rt(i), rs(i)),
  executeReserved,
  i => cpu0.execTNE(rt(i), rs(i)),
  executeReserved,

  i => cpu0.execDSLL(rd(i), rt(i), sa(i)),
  executeReserved,
  i => cpu0.execDSRL(rd(i), rt(i), sa(i)),
  i => cpu0.execDSRA(rd(i), rt(i), sa(i)),
  i => cpu0.execDSLL32(rd(i), rt(i), sa(i)),
  executeReserved,
  i => cpu0.execDSRL32(rd(i), rt(i), sa(i)),
  i => cpu0.execDSRA32(rd(i), rt(i), sa(i)),
]);

function executeSpecial(i) {
  specialTable[specialOp(i)](i);
}

// Expose all the functions that we don't yet generate
n64js.executeUnknown = executeUnknown;

function validateCopOpTable(cases) {
  if (cases.length != 32) {
    throw "Cop table is unexpected size.";
  }
  return cases;
}

function executeCop0(i) {
  // CO=1 operations decode only the function field; operand bits are ignored.
  if (i & 0x02000000) {
    cpu0.execTLB(tlbop(i));
    return;
  }
  switch (copOp(i)) {
    case 0: cpu0.execMFC0(rt(i), fs(i)); return;
    case 1: cpu0.execDMFC0(rt(i), fs(i)); return;
    case 4: cpu0.execMTC0(rt(i), fs(i)); return;
    case 5: cpu0.execDMTC0(rt(i), fs(i)); return;
    // CFC0, CTC0 and BC0 are recognized but inert on the VR4300.
    case 2: case 6: case 8: return;
    default: cpu0.execRESERVED(0); return;
  }
}

const cop1Table = validateCopOpTable([
  i => cpu0.execMFC1(rt(i), fs(i)),
  i => cpu0.execDMFC1(rt(i), fs(i)),
  i => cpu0.execCFC1(rt(i), fs(i)),
  i => cpu0.execDCFC1(rt(i), fs(i)),
  i => cpu0.execMTC1(rt(i), fs(i)),
  i => cpu0.execDMTC1(rt(i), fs(i)),
  i => cpu0.execCTC1(rt(i), fs(i)),
  i => cpu0.execDCTC1(rt(i), fs(i)),

  executeBCInstr,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,

  i => cpu1.execSInstr(copFmtFuncOp(i), fd(i), fs(i), ft(i)),
  i => cpu1.execDInstr(copFmtFuncOp(i), fd(i), fs(i), ft(i)),
  executeCop1Reserved,
  executeCop1Reserved,
  i => cpu1.execWInstr(copFmtFuncOp(i), fd(i), fs(i), ft(i)),
  i => cpu1.execLInstr(copFmtFuncOp(i), fd(i), fs(i), ft(i)),
  executeCop1Reserved,
  executeCop1Reserved,

  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
  executeCop1Reserved,
]);

function executeCop1(i) {
  //assert( (cpu0.getControlU32(cpu0reg.controlSR) & SR_CU1) !== 0, "SR_CU1 in inconsistent state" );
  cop1Table[copOp(i)](i);
}

const cop2Table = validateCopOpTable([
  i => cpu0.execMFC2(rt(i)),
  i => cpu0.execDMFC2(rt(i)),
  i => cpu0.execCFC2(rt(i)),
  i => cpu0.execDCFC2(rt(i)),
  i => cpu0.execMTC2(rt(i)),
  i => cpu0.execDMTC2(rt(i)),
  i => cpu0.execCTC2(rt(i)),
  i => cpu0.execDCTC2(rt(i)),

  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,

  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,

  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
  executeUnknown,
]);

function executeCop2(i) {
  cop2Table[copOp(i)](i);
}

function executeCop3(i) {
  cpu0.raiseRESERVEDException(0);
}

function executeCop1_disabled(i) {
  assert((cpu0.getControlU32(cpu0reg.controlStatus) & SR_CU1) === 0, "SR_CU1 in inconsistent state");

  cpu0.raiseCopXUnusable(1);
}
n64js.executeCop1_disabled = executeCop1_disabled;

function validateRegImmOpTable(cases) {
  if (cases.length != 32) {
    throw "RegImm table is unexpected size.";
  }
  return cases;
}

const regImmTable = validateRegImmOpTable([
  i => cpu0.execBLTZ(rs(i), offset(i)),
  i => cpu0.execBGEZ(rs(i), offset(i)),
  i => cpu0.execBLTZL(rs(i), offset(i)),
  i => cpu0.execBGEZL(rs(i), offset(i)),
  executeReserved,
  executeReserved,
  executeReserved,
  executeReserved,

  i => cpu0.execTGEI(rs(i), imms(i)),
  i => cpu0.execTGEIU(rs(i), imms(i)),
  i => cpu0.execTLTI(rs(i), imms(i)),
  i => cpu0.execTLTIU(rs(i), imms(i)),
  i => cpu0.execTEQI(rs(i), imms(i)),
  executeReserved,
  i => cpu0.execTNEI(rs(i), imms(i)),
  executeReserved,

  i => cpu0.execBLTZAL(rs(i), offset(i)),
  i => cpu0.execBGEZAL(rs(i), offset(i)),
  i => cpu0.execBLTZALL(rs(i), offset(i)),
  i => cpu0.execBGEZALL(rs(i), offset(i)),
  executeReserved,
  executeReserved,
  executeReserved,
  executeReserved,

  executeReserved,
  executeReserved,
  executeReserved,
  executeReserved,
  executeReserved,
  executeReserved,
  executeReserved,
  executeReserved,
]);

function executeRegImm(i) {
  return regImmTable[regImmOp(i)](i);
}

function validateSimpleOpTable(cases) {
  if (cases.length != 64) {
    throw "Simple table is unexpected size.";
  }
  return cases;
}

function executeOp(i) {
  return simpleTable[simpleOp(i)](i);
}

function executeBreakpointOrReserved(i) {
  if (n64js.breakpoints().isBreakpoint(cpu0.pc)) {
    cpu0.execBreakpoint();
  } else {
    cpu0.execRESERVED(0);
  }
}

const simpleTable = validateSimpleOpTable([
  executeSpecial,
  executeRegImm,
  i => cpu0.execJ(jumpAddress(cpu0.pc, i)),
  i => cpu0.execJAL(jumpAddress(cpu0.pc, i)),
  i => cpu0.execBEQ(rt(i), rs(i), offset(i)),
  i => cpu0.execBNE(rt(i), rs(i), offset(i)),
  i => cpu0.execBLEZ(rs(i), offset(i)),
  i => cpu0.execBGTZ(rs(i), offset(i)),

  i => cpu0.execADDI(rt(i), rs(i), imms(i)),
  i => cpu0.execADDIU(rt(i), rs(i), imms(i)),
  i => cpu0.execSLTI(rt(i), rs(i), imms(i)),
  i => cpu0.execSLTIU(rt(i), rs(i), imms(i)),
  i => cpu0.execANDI(rt(i), rs(i), imm(i)),
  i => cpu0.execORI(rt(i), rs(i), imm(i)),
  i => cpu0.execXORI(rt(i), rs(i), imm(i)),
  i => cpu0.execLUI(rt(i), imm(i)),

  executeCop0,
  executeCop1_disabled,
  executeCop2,
  executeCop3,
  i => cpu0.execBEQL(rt(i), rs(i), offset(i)),
  i => cpu0.execBNEL(rt(i), rs(i), offset(i)),
  i => cpu0.execBLEZL(rs(i), offset(i)),
  i => cpu0.execBGTZL(rs(i), offset(i)),

  i => cpu0.execDADDI(rt(i), rs(i), imms(i)),
  i => cpu0.execDADDIU(rt(i), rs(i), imms(i)),
  i => cpu0.execLDL(rt(i), base(i), imms(i)),
  i => cpu0.execLDR(rt(i), base(i), imms(i)),
  executeBreakpointOrReserved,
  executeReserved,
  executeReserved,
  i => cpu0.execRESERVED(0),

  i => cpu0.execLB(rt(i), base(i), imms(i)),
  i => cpu0.execLH(rt(i), base(i), imms(i)),
  i => cpu0.execLWL(rt(i), base(i), imms(i)),
  i => cpu0.execLW(rt(i), base(i), imms(i)),
  i => cpu0.execLBU(rt(i), base(i), imms(i)),
  i => cpu0.execLHU(rt(i), base(i), imms(i)),
  i => cpu0.execLWR(rt(i), base(i), imms(i)),
  i => cpu0.execLWU(rt(i), base(i), imms(i)),

  i => cpu0.execSB(rt(i), base(i), imms(i)),
  i => cpu0.execSH(rt(i), base(i), imms(i)),
  i => cpu0.execSWL(rt(i), base(i), imms(i)),
  i => cpu0.execSW(rt(i), base(i), imms(i)),
  i => cpu0.execSDL(rt(i), base(i), imms(i)),
  i => cpu0.execSDR(rt(i), base(i), imms(i)),
  i => cpu0.execSWR(rt(i), base(i), imms(i)),
  i => cpu0.execCACHE(rt(i), base(i), imms(i)),

  i => cpu0.execLL(rt(i), base(i), imms(i)),
  i => cpu0.execLWC1(rt(i), base(i), imms(i)),
  i => cpu0.execLWC2(rt(i), base(i), imms(i)),
  executeReserved,
  i => cpu0.execLLD(rt(i), base(i), imms(i)),
  i => cpu0.execLDC1(rt(i), base(i), imms(i)),
  i => cpu0.execLDC2(rt(i), base(i), imms(i)),
  i => cpu0.execLD(rt(i), base(i), imms(i)),

  i => cpu0.execSC(rt(i), base(i), imms(i)),
  i => cpu0.execSWC1(rt(i), base(i), imms(i)),
  i => cpu0.execSWC2(rt(i), base(i), imms(i)),
  executeReserved,
  i => cpu0.execSCD(rt(i), base(i), imms(i)),
  i => cpu0.execSDC1(rt(i), base(i), imms(i)),
  i => cpu0.execSDC2(rt(i), base(i), imms(i)),
  i => cpu0.execSD(rt(i), base(i), imms(i)),
]);

n64js.singleStep = function () {
  const breakpoints = n64js.breakpoints();

  let restoreAddress = null;
  if (breakpoints.isBreakpoint(cpu0.pc)) {
    restoreAddress = cpu0.pc;
    breakpoints.toggle(restoreAddress);
  }

  cpu0.run(1);

  if (restoreAddress !== null) {
    breakpoints.toggle(restoreAddress);
  }
};

function revalidateFragment(fragment, cpu0) {
  if (performanceProfile.enabled) {
    performanceProfile.counters.fragmentRevalidations++;
  }
  // Comparing short traces directly is collision-free and exits on the first
  // changed word. Include every traced PC, including branch targets/delay slots.
  for (let i = 0; i < fragment.instructionPCs.length; i++) {
    if (cpu0.readInstructionForValidation(fragment.instructionPCs[i]) !== fragment.instructionWords[i]) {
      fragment.invalidate();
      return;
    }
  }
  fragment.reuse();
}

function canEnterFragment(fragment, cpu0, eventQueue) {
  return eventQueue.cyclesToFirstEvent >= fragment.opsCompiled &&
    (cpu0.delayPC === null || fragment.entryDelayPC !== null);
}

// Hot compiled-fragment dispatch loop. This is performance critical (~millions
// of runs per second across short traces), so canEnterFragment, finishFragment,
// eventQueue.incrementCount, and primary getNextFragment checks are manually
// inlined across contiguous compiled fragments, while fireEvents(), secondary
// successor lookups, and isUnfinishedTrace() checks stay out-of-line on the
// cold paths. The unsigned bounds check prevents out-of-bounds array reads when
// self-loops return opsExecuted > opsCompiled. Kept in a standalone function
// rather than nested inside CPU0.runImpl() so the megamorphic fragment.func()
// loop does not bloat register allocation or OSR tiering across the
// interpreter loop.
function executeFragment(fragment, cpu0, eventQueue) {
  do {
    if (
      eventQueue.cyclesToFirstEvent < fragment.opsCompiled ||
      (cpu0.delayPC !== null && fragment.entryDelayPC === null)
    ) {
      // We're close to another event or in a delay slot for a non-delay fragment: drop to the interpreter.
      return null;
    }
    fragment.executionCount++;
    cpu0.fragmentOps = 0;
    cpu0.rspFragmentOps = 0;
    const opsExecuted = fragment.func();
    const cycles = opsExecuted - cpu0.fragmentCycles;
    cpu0.fragmentOps = -1;
    cpu0.fragmentCycles = 0;
    cpu0.rspFragmentOps = 0;
    if (!kAccurateCountUpdating) {
      cpu0.controlCountValue += cycles;
    }
    if ((eventQueue.cyclesToFirstEvent -= cycles) <= 0) {
      eventQueue.fireEvents();
    }
    const nextFragments = fragment.nextFragments;
    let nextFragment = (opsExecuted >>> 0) < nextFragments.length ? nextFragments[opsExecuted] : undefined;
    if (!nextFragment || nextFragment.entryPC !== cpu0.pc) {
      nextFragment = fragment.lookupNextFragment(cpu0.pc, opsExecuted);
    }
    if (nextFragment && nextFragment.func === undefined && nextFragment.isUnfinishedTrace()) {
      nextFragment.invalidate();
    }
    fragment = nextFragment;
  } while (!cpu0.stuffToDo && fragment !== null && fragment.func !== undefined);

  return fragment;
}

function executeFragmentProfiled(fragment, cpu0, eventQueue) {
  if (!canEnterFragment(fragment, cpu0, eventQueue)) {
    // We're close to another event or in a delay slot for a non-delay fragment: drop to the interpreter.
    return null;
  }
  fragment.executionCount++;
  cpu0.fragmentOps = 0;
  cpu0.rspFragmentOps = 0;
  const opsExecuted = fragment.func();
  performanceProfile.counters.fragmentRuns++;
  performanceProfile.counters.compiledOps += opsExecuted;

  cpu0.finishFragment(opsExecuted);

  return fragment.getNextFragment(cpu0.pc, opsExecuted);
}

// We need just one of these - declare at global scope to avoid generating garbage
const fragmentContext = new FragmentContext();

function addOpToFragment(fragment, entry_pc, instruction, c, entryDelayPC = null) {
  assert(!fragment.func, `attempting to append op to already-compiled fragment ${toString32(fragment.entryPC)}`);
  if (fragment.opsCompiled === 0) {
    fragment.entryDelayPC = entryDelayPC;
  }

  // FIXME: this fires for loops to self.
  // if (fragment.opsCompiled > 0 && entry_pc == fragment.entryPC) {
  //   console.log(`re-entering ${toString32(entry_pc)}`)
  // }

  fragment.opsCompiled++;
  fragment.recordInstruction(entry_pc, instruction, c.pc, c.nextPC);
  if (instructionBailsOut(entry_pc, instruction)) {
    fragment.bailedOut = true;
  }

  // Break out of the trace as soon as we branch, or too many ops, or last op generated an interrupt (stuffToDo set)
  // TODO: the stuffToDo check won't work for fragments interrupted via exceptions. 
  //       would it be better to just always check if the control flow is as expected?
  const shouldStopBranch = shouldStopOnBranch(fragment, entry_pc, c, entryDelayPC);
  const reachedLengthLimit = fragment.opsCompiled >= kFragmentLengthLimit;
  const shouldCompile = shouldStopBranch || reachedLengthLimit || Boolean(c.stuffToDo) || fragment.bailedOut;

  if (shouldCompile) {
    compileFragment(fragment, c);
    fragment = c.hardware.fragmentCache.lookupFragment(c.pc);
  }
  return fragment;
}

// Decides whether the instruction just appended should terminate the trace due
// to control flow (returning to the fragment's entry state or taking a branch).
//
// Why these conditions work together:
// 1. atSelfLoopBackEdge: stops as soon as execution returns to the fragment's
//    entry state (pc === entryPC && delayPC === entryDelayPC) so the fragment
//    captures a single complete loop iteration that compileFragment can wrap in
//    a do-while loop. This also catches rotated loops entered at their bottom
//    branch test (2-op branch + delay slot -> loop top -> sequential fall-
//    through back to entryPC, where fellThrough is true).
// 2. fellThrough: sequential execution (pc === entryPC + 4) and untaken
//    Branch-Likely instructions (which annul their delay slot when not in a
//    delay slot themselves, advancing pc to entryPC + 8) are fall-throughs, not
//    taken branches, and must not stop the trace unless they land back at the
//    fragment's entry state.
// 3. Taken non-self-loop branches: backward branches (pc <= entryPC, such as
//    an inner loop back-edge reached from a preheader) stop after at least
//    kMinOpsBeforeBranchStop (3) instructions so 2-op entry branch stubs trace
//    into their target block; forward branches (pc > entryPC, such as an
//    internal if/else diamond inside a loop) require at least
//    kMinOpsBeforeForwardBranchStop (9) instructions so multi-branch loop
//    bodies can reach their back-edge before stopping.
function isReturnToInFragmentCall(fragment, targetPC) {
  const words = fragment.instructionWords;
  const pcs = fragment.instructionPCs;
  for (let i = words.length - 3; i >= 0; i--) {
    if (simpleOp(words[i]) === OP_JAL && ((pcs[i] + 8) >>> 0) === targetPC) {
      return true;
    }
  }
  return false;
}

function shouldStopOnBranch(fragment, entryPC, c, entryDelayPC) {
  const atSelfLoopBackEdge = fragment.isAtEntryState(c.pc, c.delayPC);
  const fellThrough = c.pc === ((entryPC + 4) >>> 0) || (entryDelayPC === null && c.pc === ((entryPC + 8) >>> 0));
  if (atSelfLoopBackEdge || fellThrough) {
    return atSelfLoopBackEdge;
  }
  const treatAsForward = c.pc > entryPC ||
    (fragment.opsCompiled < kMinOpsBeforeForwardBranchStop && isReturnToInFragmentCall(fragment, c.pc));
  const minOps = treatAsForward ? kMinOpsBeforeForwardBranchStop : kMinOpsBeforeBranchStop;
  return fragment.opsCompiled >= minOps;
}

function withinSelfLoopBodyLimit(fragment) {
  if (fragment.opsCompiled <= kMaxSelfLoopBodyOps) {
    return true;
  }
  if (fragment.opsCompiled > kMaxSelfLoopTotalOps) {
    return false;
  }
  let nonNopOps = 0;
  for (let i = 0; i < fragment.instructionWords.length; i++) {
    if (fragment.instructionWords[i] !== 0) {
      nonNopOps++;
      if (nonNopOps > kMaxSelfLoopBodyOps) {
        return false;
      }
    }
  }
  return true;
}

// A fragment can be wrapped in an internal do-while loop if it ends in the
// exact same PC and delay-slot state it started in, did not bail out to the
// interpreter, and its body is short enough (<= kMaxSelfLoopBodyOps non-NOP
// ops, <= kMaxSelfLoopTotalOps total) to stay within the JS JIT's inlining
// budget.
function canCompileAsSelfLoop(fragment, c) {
  const loopsToEntry = fragment.isAtEntryState(c.pc, c.delayPC);
  return loopsToEntry && withinSelfLoopBodyLimit(fragment) && !fragment.bailedOut;
}

function compileFragment(fragment, c = cpu0) {
  if (performanceProfile.enabled) {
    performanceProfile.counters.fragmentCompilations++;
  }

  const bodyCode = compileTraceSteps(fragment, fragmentContext, {
    selfLoop: canCompileAsSelfLoop(fragment, c),
  });

  let header = '';
  if (fragment.usesCop1) {
    header += `const SR_CU1 = ${toString32(SR_CU1)};\n`;
    header += `const FPCSR_C = ${toString32(FPCSR_C)};\n`;
  }

  const code = `
  return function fragment_${toString32(fragment.entryPC)}_${fragment.opsCompiled}() {
  ${header}
  ${bodyCode}
}`;

  // Clear these strings and recorded steps to reduce garbage
  fragment.bodyCode = '';
  fragment.traceSteps = [];

  fragment.func = new Function("c", "cpu1", "rsp", code)(cpu0, cpu1, rsp);
  fragment.nextFragments = [];
  for (let i = 0; i <= fragment.opsCompiled; i++) {
    fragment.nextFragments.push(undefined);
  }
}

n64js.executeOp = executeOp;
