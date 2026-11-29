import { beforeEach, describe, expect, test } from 'bun:test';
import * as regs from './cpu0reg.js';
import {
  ADDIU_T0_1,
  compileFragmentAt,
  createTestEmulator,
  iop,
  resetTestHardware,
  warmFragmentLookup,
  writeTLBEntry,
} from './test_helpers.js';
import { SR_EXL, SR_IE } from './r4300.js';

const emulator = await createTestEmulator();
const hardware = emulator.hardware;
const cpu = emulator.cpu0;

const UT_VEC = 0x80000000;
const E_VEC = 0x80000180;
const CAUSE_BD = 0x80000000;
const CAUSE_EXCMASK = 0x7c;
const CAUSE_IP8 = 0x00008000;
const SR_IM8 = 0x00008000;
const ERET = 0x42000018;
const NOP = 0x00000000;

function resetCPUState() {
  resetTestHardware(hardware);
  cpu.controlCountValue = 0;
  cpu.opsExecuted = 0;
  hardware.fragmentCache.reset();
}

beforeEach(() => {
  resetCPUState();
});

function withFetchSpies(fn) {
  const origRunImpl = cpu.runImpl;
  const origTranslateReadSlow = cpu.translateReadSlow;
  const origUnalignedLoad = cpu.unalignedLoad;
  let runImplCalls = 0;
  let translateReadSlowCalls = 0;
  let unalignedLoadCalls = 0;

  cpu.runImpl = function () {
    runImplCalls++;
    return origRunImpl.call(this);
  };
  cpu.translateReadSlow = function (address) {
    translateReadSlowCalls++;
    return origTranslateReadSlow.call(this, address);
  };
  cpu.unalignedLoad = function (address) {
    unalignedLoadCalls++;
    return origUnalignedLoad.call(this, address);
  };

  try {
    fn({
      get runImplCalls() { return runImplCalls; },
      get translateReadSlowCalls() { return translateReadSlowCalls; },
      get unalignedLoadCalls() { return unalignedLoadCalls; },
    });
  } finally {
    delete cpu.runImpl;
    delete cpu.translateReadSlow;
    delete cpu.unalignedLoad;
  }
}

describe('non-throwing interpreter instruction fetch', () => {
  test('fetches KSEG0, KSEG1, SP-DMEM, and mapped KUSEG/KSSEG/KSEG3 words including 0xffffffff', () => {
    hardware.ram.set32(0x000000, 0x11223344);
    hardware.ram.set32(0x7ffffc, 0xffffffff);
    hardware.ram.set32(0x002004, 0x89abcdef);
    hardware.ram.set32(0x003008, 0xfedcba98);
    hardware.ram.set32(0x003ffc, 0x76543210);
    hardware.sp_mem.set32(0x0040, 0xdeadbeef);

    // KSEG0 RAM fast path (including 0xffffffff so < 0 fault sentinel never collides).
    expect(cpu.fetchInstruction(0x80000000 | 0)).toBe(0x11223344);
    expect(cpu.fetchInstruction(0x807ffffc | 0)).toBe(0xffffffff);

    // KSEG1 uncached RAM, SP-DMEM, and invalid KSEG0.
    expect(cpu.fetchInstruction(0xa0000000 | 0)).toBe(0x11223344);
    expect(cpu.fetchInstruction(0xa07ffffc | 0)).toBe(0xffffffff);
    expect(cpu.fetchInstruction(0xa4000040 | 0)).toBe(0xdeadbeef);
    expect(cpu.fetchInstruction(0x80800000 | 0)).toBe(0);

    // Mapped KUSEG (0x7f000000), KSSEG (0xc0002000), and KSEG3 (0xffffe000 / 0xfffffffc).
    // Include bit 25 set in EntryLo PFN so (pfne << 6) has bit 31 set, verifying wrap & >= 0 return.
    writeTLBEntry(cpu, 0, 0x7f000000, (0x02000000 | 0x80) | 0x07, 0xc7);
    writeTLBEntry(cpu, 1, 0xc0002000, 0x87, 0xc7);
    writeTLBEntry(cpu, 2, 0xffffe000, 0x87, 0xc7);

    // Cold hits populate tlbReadTags; second fetch hits warm cache without tlbFindEntry.
    expect(cpu.fetchInstruction(0x7f000004 | 0)).toBe(0x89abcdef);
    expect(cpu.fetchInstruction(0x7f001008 | 0)).toBe(0xfedcba98);
    expect(cpu.fetchInstruction(0xc0002004 | 0)).toBe(0x89abcdef);
    expect(cpu.fetchInstruction(0xfffffffc | 0)).toBe(0x76543210);

    const origFind = cpu.tlbFindEntry;
    cpu.tlbFindEntry = () => {
      throw new Error('Unexpected tlbFindEntry on warm mapped instruction fetch');
    };
    try {
      expect(cpu.fetchInstruction(0x7f000004 | 0)).toBe(0x89abcdef);
      expect(cpu.fetchInstruction(0x7f001008 | 0)).toBe(0xfedcba98);
      expect(cpu.fetchInstruction(0xc0002004 | 0)).toBe(0x89abcdef);
      expect(cpu.fetchInstruction(0xfffffffc | 0)).toBe(0x76543210);
    } finally {
      cpu.tlbFindEntry = origFind;
    }
  });

  test('handles instruction-fetch TLBL UT_VEC without throwing or unwinding runImpl', () => {
    hardware.ram.set32(0x000000, ADDIU_T0_1); // Handler at UT_VEC: t0 += 1
    hardware.ram.set32(0x000004, ADDIU_T0_1);
    cpu.setControlU64(regs.controlEntryHi, 0x1234005an);
    cpu.setControlU32(regs.controlContext, 0xaa000000);
    cpu.pc = 0x7f012340;

    withFetchSpies(spies => {
      cpu.run(2); // Cycle 1: TLBL UT_VEC fault; Cycle 2: execute ADDIU at UT_VEC.
      expect(spies.runImplCalls).toBe(1);
      expect(spies.translateReadSlowCalls).toBe(0);
      expect(spies.unalignedLoadCalls).toBe(0);
    });

    expect(cpu.pc).toBe(UT_VEC + 4);
    expect(cpu.delayPC).toBeNull();
    expect(cpu.branchTarget).toBeNull();
    expect(cpu.getRegU32Lo(8)).toBe(1);
    expect(cpu.getOpsExecuted()).toBe(2);
    expect(cpu.getControlU32(regs.controlStatus) & SR_EXL).toBe(SR_EXL);
    expect(cpu.getControlU32(regs.controlCause) & (CAUSE_BD | CAUSE_EXCMASK))
      .toBe(regs.causeExcCodeTLBL << regs.causeExcShift);
    expect(cpu.getControlU64(regs.controlEPC)).toBe(0x000000007f012340n);
    expect(cpu.getControlU64(regs.controlBadVAddr)).toBe(0x000000007f012340n);
    expect(cpu.getControlU32(regs.controlContext)).toBe((0xaa000000 | ((0x7f012340 >>> 13) << 4)) >>> 0);
    expect(cpu.getControlU64(regs.controlEntryHi)).toBe(0x000000007f01205an);
  });

  test('handles instruction-fetch TLBL E_VEC (invalid page) without unwinding runImpl', () => {
    // Valid bit (TLBLO_V = 2) cleared on even page of 0x7f020000.
    writeTLBEntry(cpu, 4, 0x7f020000, 0x81, 0xc7);
    hardware.ram.set32(0x000180, ADDIU_T0_1); // Handler at E_VEC
    cpu.setControlU64(regs.controlEntryHi, 0x00000033n);
    cpu.pc = 0x7f020100;

    withFetchSpies(spies => {
      cpu.run(2); // Cycle 1: TLBL E_VEC; Cycle 2: execute ADDIU at E_VEC.
      expect(spies.runImplCalls).toBe(1);
      expect(spies.translateReadSlowCalls).toBe(0);
      expect(spies.unalignedLoadCalls).toBe(0);
    });

    expect(cpu.pc).toBe(E_VEC + 4);
    expect(cpu.getRegU32Lo(8)).toBe(1);
    expect(cpu.getOpsExecuted()).toBe(2);
    expect(cpu.getControlU32(regs.controlStatus) & SR_EXL).toBe(SR_EXL);
    expect(cpu.getControlU32(regs.controlCause) & (CAUSE_BD | CAUSE_EXCMASK))
      .toBe(regs.causeExcCodeTLBL << regs.causeExcShift);
    expect(cpu.getControlU64(regs.controlEPC)).toBe(0x000000007f020100n);
    expect(cpu.getControlU64(regs.controlBadVAddr)).toBe(0x000000007f020100n);
    expect(cpu.getControlU64(regs.controlEntryHi)).toBe(0x000000007f020033n);
  });

  test('sets Cause.BD, EPC, BadVAddr, Context and EntryHi on delay-slot instruction-fetch TLBL', () => {
    // Map even page 0x7f000000 -> phys 0x2000; leave odd page 0x7f001000 invalid (E_VEC)
    // and next pair 0x7f002000 unmapped (UT_VEC).
    for (const { caseName, baseVA, lo1, expectedVec } of [
      { caseName: 'UT_VEC in KUSEG', baseVA: 0x7f000000, lo1: null, expectedVec: UT_VEC },
      { caseName: 'E_VEC in KUSEG', baseVA: 0x7f000000, lo1: 0xc1, expectedVec: E_VEC },
      { caseName: 'UT_VEC in KSEG3', baseVA: 0xe0000000, lo1: null, expectedVec: UT_VEC },
    ]) {
      resetCPUState();
      if (lo1 === null) {
        // Map only 0x...0000/0x...1000? Put branch at 0x...1ffc so delay slot is at 0x...2000 (unmapped).
        writeTLBEntry(cpu, 2, baseVA, 0x87, 0xc7);
        hardware.ram.set32(0x003ffc, iop(0x04, 0, 0, 10)); // BEQ r0, r0, +10 at baseVA + 0x1ffc
        cpu.pc = (baseVA + 0x1ffc) >>> 0;
      } else {
        // Even page valid, odd page invalid: branch at baseVA + 0xffc, delay slot at baseVA + 0x1000.
        writeTLBEntry(cpu, 2, baseVA, 0x87, lo1);
        hardware.ram.set32(0x002ffc, iop(0x04, 0, 0, 10)); // BEQ r0, r0, +10 at baseVA + 0xffc
        cpu.pc = (baseVA + 0x0ffc) >>> 0;
      }

      const branchPC = cpu.pc;
      const delaySlotPC = (branchPC + 4) >>> 0;
      const expectedEPC = BigInt.asUintN(64, BigInt(branchPC | 0));
      const expectedBadVA = BigInt.asUintN(64, BigInt(delaySlotPC | 0));
      const expectedEntryHi = (expectedBadVA & 0xffffffe000n) | 0x42n;

      hardware.ram.set32(expectedVec & 0x7fffff, ADDIU_T0_1);
      cpu.setControlU64(regs.controlEntryHi, 0x42n);

      withFetchSpies(spies => {
        // Cycle 1: BEQ executes (sets delayPC); Cycle 2: delay-slot fetch TLBL; Cycle 3: handler op.
        cpu.run(3);
        expect(spies.runImplCalls, caseName).toBe(1);
        expect(spies.translateReadSlowCalls, caseName).toBe(0);
      });

      expect(cpu.pc, caseName).toBe(expectedVec + 4);
      expect(cpu.delayPC, caseName).toBeNull();
      expect(cpu.branchTarget, caseName).toBeNull();
      expect(cpu.getRegU32Lo(8), caseName).toBe(1);
      expect(cpu.getOpsExecuted(), caseName).toBe(3);
      expect(cpu.getControlU32(regs.controlStatus) & SR_EXL, caseName).toBe(SR_EXL);
      expect(cpu.getControlU32(regs.controlCause) & (CAUSE_BD | CAUSE_EXCMASK), caseName)
        .toBe(CAUSE_BD | (regs.causeExcCodeTLBL << regs.causeExcShift));
      expect(cpu.getControlU64(regs.controlEPC), caseName).toBe(expectedEPC);
      expect(cpu.getControlU64(regs.controlBadVAddr), caseName).toBe(expectedBadVA);
      expect(cpu.getControlU32(regs.controlContext) & 0x7ffff0, caseName).toBe((delaySlotPC >>> 13) << 4);
      expect(cpu.getControlU64(regs.controlEntryHi), caseName).toBe(expectedEntryHi);
    }
  });

  test('handles unaligned PC AdEL across KSEG0, unmapped KUSEG, and delay slots without unwinding', () => {
    for (const { caseName, startPC, delayPC } of [
      { caseName: 'KSEG0 unaligned', startPC: 0x80001002, delayPC: null },
      { caseName: 'unmapped KUSEG unaligned (AdEL before TLBL)', startPC: 0x7f000001, delayPC: null },
      { caseName: 'KSEG3 unaligned in delay slot', startPC: 0xe0001003, delayPC: 0x80002000 },
    ]) {
      resetCPUState();
      hardware.ram.set32(0x000180, ADDIU_T0_1);
      cpu.setControlU64(regs.controlEntryHi, 0x0000000012340077n);
      cpu.pc = startPC;
      cpu.delayPC = delayPC;

      withFetchSpies(spies => {
        cpu.run(2); // Cycle 1: AdEL; Cycle 2: handler at E_VEC.
        expect(spies.runImplCalls, caseName).toBe(1);
        expect(spies.translateReadSlowCalls, caseName).toBe(0);
        expect(spies.unalignedLoadCalls, caseName).toBe(0);
      });

      const expectedCause = (delayPC !== null ? CAUSE_BD : 0) | (regs.causeExcCodeAdEL << regs.causeExcShift);
      const expectedEPC = BigInt.asUintN(64, BigInt(((delayPC !== null ? startPC - 4 : startPC) | 0)));
      const expectedBadVA = BigInt.asUintN(64, BigInt(startPC | 0));

      expect(cpu.pc, caseName).toBe(E_VEC + 4);
      expect(cpu.delayPC, caseName).toBeNull();
      expect(cpu.getRegU32Lo(8), caseName).toBe(1);
      expect(cpu.getControlU32(regs.controlStatus) & SR_EXL, caseName).toBe(SR_EXL);
      expect(cpu.getControlU32(regs.controlCause) & (CAUSE_BD | CAUSE_EXCMASK), caseName).toBe(expectedCause);
      expect(cpu.getControlU64(regs.controlEPC), caseName).toBe(expectedEPC);
      expect(cpu.getControlU64(regs.controlBadVAddr), caseName).toBe(expectedBadVA);
      // AdEL must not clobber EntryHi.
      expect(cpu.getControlU64(regs.controlEntryHi), caseName).toBe(0x0000000012340077n);
    }
  });

  test('stops cleanly when kEventRunForCycles expires on the exact fault cycle', () => {
    hardware.ram.set32(0x000000, ADDIU_T0_1);
    cpu.pc = 0x7f050000;

    withFetchSpies(spies => {
      cpu.run(1);
      expect(spies.runImplCalls).toBe(1);
    });

    expect(cpu.pc).toBe(UT_VEC);
    expect(cpu.stuffToDo).toBe(0);
    expect(cpu.getRegU32Lo(8)).toBe(0); // Exception vector did not execute yet.
    expect(cpu.getOpsExecuted()).toBe(1);
    expect(cpu.getControlU32(regs.controlStatus) & SR_EXL).toBe(SR_EXL);
    expect(cpu.getControlU64(regs.controlEPC)).toBe(0x000000007f050000n);
  });

  test('stops cleanly when an event halts execution on the exact fault cycle', () => {
    hardware.ram.set32(0x000000, ADDIU_T0_1);
    cpu.pc = 0x7f050000;
    let fired = 0;
    cpu.addEvent('TestHalt', 1, () => {
      fired++;
      cpu.breakExecution();
    });

    withFetchSpies(spies => {
      cpu.run(10);
      expect(spies.runImplCalls).toBe(1);
    });

    expect(fired).toBe(1);
    expect(cpu.pc).toBe(UT_VEC);
    expect(cpu.getRegU32Lo(8)).toBe(0); // Halted before executing handler.
    expect(cpu.getOpsExecuted()).toBe(1);
  });

  test('masks Compare interrupt firing on the fault cycle until ERET clears EXL', () => {
    // Enable IE + IM8 (timer interrupt). Set Count=0, Compare=1 -> fires in 2 cycles.
    // Cycle 1: NOP at 0x80001000 (mapped jump/fallthrough? Use J 0x7f060000? Even simpler:
    // set Count=0, Compare=1 -> Compare event is 2 cycles away; execute 1 NOP at KSEG0 that
    // jumps? Or set controlCountValue=1 so Compare fires in exactly 1 cycle!).
    cpu.setControlU32(regs.controlStatus, SR_IE | SR_IM8);
    cpu.setCount(0);
    cpu.controlCountValue = 1; // 1 cycle until COUNT reaches 1
    cpu.setCompare(1);
    expect(cpu.getCyclesUntilEvent('Compare')).toBe(1);

    // UT_VEC handler: increment t0, then ERET back to 0x80002000 (skip faulting PC via MTC0 EPC?
    // Even simpler: set up UT_VEC to map page or just patch EPC? Let's write a 3-op handler:
    // ADDIU t0, t0, 1; MTC0 r0? No: let's just map 0x80002000 via EPC before ERET, or put
    // valid code at 0x7f060000 after TLBWI? Actually just ERET after ADDIU t1=0x80002000; MTC0 t1, EPC!).
    // OR even simpler: put ERET at UT_VEC+4, with EPC overwritten to 0x80002000 using LUI+MTC0!
    // LUI t1, 0x8000 (0x3c098000); ORI t1, t1, 0x2000 (0x35292000); MTC0 t1, EPC (0x40897000); ERET.
    hardware.ram.set32(0x000000, ADDIU_T0_1);
    hardware.ram.set32(0x000004, iop(0x0f, 0, 9, 0x8000)); // LUI t1, 0x8000
    hardware.ram.set32(0x000008, iop(0x0d, 9, 9, 0x2000)); // ORI t1, t1, 0x2000
    hardware.ram.set32(0x00000c, 0x40897000); // MTC0 t1, EPC
    hardware.ram.set32(0x000010, ERET);
    // Interrupt handler at E_VEC: ADDIU t2, t2, 1 (r10 += 1)
    hardware.ram.set32(0x000180, iop(0x09, 10, 10, 1));
    hardware.ram.set32(0x002000, NOP);

    cpu.pc = 0x7f060000;

    withFetchSpies(spies => {
      // Cycle 1: TLBL UT_VEC + Compare fires (CAUSE_IP8 set, masked by EXL).
      // Cycles 2-6: UT_VEC executes ADDIU, LUI, ORI, MTC0, ERET (clears EXL -> takes interrupt to E_VEC).
      // Cycle 7: E_VEC executes ADDIU t2, t2, 1.
      cpu.run(7);
      expect(spies.runImplCalls).toBe(1);
    });

    expect(cpu.getRegU32Lo(8)).toBe(1);  // UT_VEC ran
    expect(cpu.getRegU32Lo(10)).toBe(1); // E_VEC timer interrupt ran after ERET
    expect(cpu.pc).toBe(E_VEC + 4);
    expect(cpu.getControlU32(regs.controlCause) & CAUSE_IP8).toBe(CAUSE_IP8);
    expect(cpu.getControlU32(regs.controlCause) & CAUSE_EXCMASK)
      .toBe(regs.causeExcCodeInt << regs.causeExcShift);
    expect(cpu.getControlU64(regs.controlEPC)).toBe(0xFFFFFFFF80002000n);
  });

  test('abandons an in-progress trace cleanly and executes compiled exception vector on fetch fault', () => {
    // Compile a hot fragment at UT_VEC first: ADDIU t0, t0, 1; JR ra; NOP.
    hardware.ram.set32(0x000000, ADDIU_T0_1);
    hardware.ram.set32(0x000004, 0x03e00008); // JR ra
    hardware.ram.set32(0x000008, NOP);
    hardware.ram.set32(0x003000, NOP);
    cpu.setRegS32Extend(31, 0x80003000);
    cpu.pc = UT_VEC;
    const vecFragment = compileFragmentAt(cpu, UT_VEC, 3);
    expect(vecFragment.func).toBeFunction();

    // Map 0x7f000000/0x7f001000 -> phys 0x2000/0x3000, leaving 0x7f002000 unmapped.
    // Place 2 NOPs at 0x7f001ff8 and 0x7f001ffc so a trace starts at 0x7f001ff8 and faults at 0x7f002000.
    writeTLBEntry(cpu, 0, 0x7f000000, 0x87, 0xc7);
    hardware.ram.set32(0x003ff8, NOP);
    hardware.ram.set32(0x003ffc, NOP);

    const traceEntry = 0x7f001ff8;
    warmFragmentLookup(hardware, traceEntry);
    cpu.setRegS32Extend(8, 0);
    cpu.setRegS32Extend(31, 0x80003000);
    cpu.pc = traceEntry;

    withFetchSpies(spies => {
      // Cycles 1-2: trace 2 NOPs at 0x7f001ff8, 0x7f001ffc.
      // Cycle 3: fetch at 0x7f002000 faults (TLBL UT_VEC).
      // Cycles 4-6: compiled UT_VEC fragment runs and returns to 0x80003000.
      cpu.run(6);
      expect(spies.runImplCalls).toBe(1);
    });

    expect(cpu.getRegU32Lo(8)).toBe(1);
    expect(cpu.pc).toBe(0x80003000);

    // The abandoned trace at traceEntry should be unfinished and reset on next lookup.
    const abandoned = hardware.fragmentCache.fragments.get(traceEntry);
    expect(abandoned).toBeDefined();
    expect(abandoned.isUnfinishedTrace()).toBe(true);
    expect(abandoned.opsCompiled).toBe(2);

    const lookedUp = hardware.fragmentCache.lookupFragment(traceEntry);
    expect(lookedUp).toBe(abandoned);
    expect(lookedUp.opsCompiled).toBe(0);
    expect(lookedUp.isUnfinishedTrace()).toBe(false);
  });
});
