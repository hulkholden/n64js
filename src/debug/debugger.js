/*global n64js*/

import * as cpu0reg from '../cpu/cpu0reg.js';
import { disassembleRange, cop0gprNames, cop1RegisterNames } from '../cpu/disassemble.js';
import * as disassemble_rsp from "../rsp/disassemble_rsp.js";
import { toggleDebugDisplayList } from '../hle/graphics/hle_graphics.js';
import { TaskOffsets } from '../hle/rsp_task_constants.js';
import { toHex, toString8, toString16, toString32, toString64 } from '../format.js';
import * as logger from '../logger.js';
import { cpu0, cpu1 } from '../cpu/r4300.js';
import * as r4300 from '../cpu/r4300.js';
import { rsp } from '../rsp/rsp.js';
import * as mi from '../devices/mi.js';
import * as dbgUI from './dbg_ui.js';

window.n64js = window.n64js || {};

export class Debugger {
  constructor() {
    /** @type {boolean} Whether the debugger is active. */
    this.active = false;

    /** @type {!HTMLElement} */
    this.cpuContent = document.getElementById('cpu-content');

    /** @type {!Array<!HTMLElement>} */
    this.cpuTabs = ['cpu0-content', 'cpu1-content'].map(id => document.getElementById(id));

    /** @type {!HTMLElement} */
    this.cpu0Disassembly = document.getElementById('cpu-disasm');

    /** @type {!HTMLElement} */
    this.rspContent = document.getElementById('rsp-content');

    /** @type {!Array<!HTMLElement>} */
    this.rspTabs = ['rsp-scalar-content', 'rsp-vector-content', 'rsp-task-content'].map(id => document.getElementById(id));

    /** @type {!HTMLElement} */
    this.rspDisassembly = document.getElementById('rsp-disasm');

    /** @type {!HTMLElement} */
    this.dynarecContent = document.getElementById('dynarec-content');

    /** @type {!HTMLElement} */
    this.memoryContent = document.getElementById('memory-content');

    /** @type {!HTMLElement} */
    this.timelineContent = document.getElementById('timeline-content');

    /** @type {R4300DebugState} */
    this.cpu0State = new R4300DebugState();

    /** @type {RSPDebugState} */
    this.rspState = new RSPDebugState();

    /** @type {number} The number of cycles executed the last time the display was updated. */
    this.lastOpExecuted = 0;

    /** @type {!Array<!Object>} A list of recent memory accesses. */
    this.recentMemoryAccesses = [];

    /** @type {number|null} The address of the last memory access. */
    this.lastMemoryAccessAddress = null;

    /**
     * When we execute a store instruction, keep track of some details so we can
     * show the value that was written.
     * @type {?Object} The address of the last memory access.
     */
    this.lastStore = null;

    /** @type {!Map<number, string>} A map of labels keyed by address. */
    this.labelMap = new Map();

    /** @type {number} How many cycles to execute before updating the debugger. */
    this.debugCycles = 10 ** 0;

    logger.initialise(document.querySelector('.output'), () => {
      return toString32(cpu0.pc);
    });

    n64js.addResetCallback(this.onReset.bind(this));

    document.querySelector('#output #clear').addEventListener('click', () => {
      logger.clear();
    });

    document.getElementById('cpu-speed').addEventListener('change', event => {
      this.debugCycles = 10 ** (event.currentTarget.value | 0);
      logger.log(`Speed is now ${this.debugCycles}`);
    });

    document.querySelector('#cpu #address').addEventListener('change', event => {
      this.cpu0State.disasmAddress = parseInt(event.currentTarget.value, 16);
      this.updateCPU();
    });
    document.querySelector('#cpu #labels').addEventListener('change', event => {
      const option = event.currentTarget.selectedOptions[0];
      this.cpu0State.disasmAddress = Number(option?.dataset.address) >>> 0;
      this.updateCPU();
    });
    this.refreshLabelSelect();

    document.querySelectorAll('#memory-content input').forEach(input => {
      input.addEventListener('change', event => {
        const parsed = parseInt(event.currentTarget.value, 16);
        this.lastMemoryAccessAddress = Number.isNaN(parsed) ? null : (parsed >>> 0);
        this.updateMemoryView();
      });
    });
    this.updateMemoryView();

    document.body.addEventListener('keydown', event => {
      let consumed = false;
      switch (event.key) {
        case 'ArrowDown': consumed = true; this.disassemblerDown(); break;
        case 'ArrowUp': consumed = true; this.disassemblerUp(); break;
        case 'PageDown': consumed = true; this.disassemblerPageDown(); break;
        case 'PageUp': consumed = true; this.disassemblerPageUp(); break;
        case 'F8': consumed = true; n64js.toggleRun(); break;
        case 'F9': consumed = true; toggleDebugDisplayList(); break;
        case 'F10': consumed = true; n64js.step(); break;
        // default: console.log(`code: ${event.key}`);
      }
      if (consumed) {
        event.preventDefault();
      }
    });

    document.querySelector('#cpu-tab').addEventListener('click', () => {
      this.updateCPU();
    })
    document.querySelector('#rsp-tab').addEventListener('click', () => {
      this.updateRSP();
    })
    document.querySelector('#memory-tab').addEventListener('click', () => {
      this.updateMemoryView();
    })
    document.querySelector('#dynarec-tab').addEventListener('click', () => {
      this.updateDynarec();
    })
    document.querySelector('#timeline-tab').addEventListener('click', () => {
      this.updateTimeline();
    })
  }

  visible() { return this.active; }
  show() { this.setVisible(true); }
  hide() { this.setVisible(false); }
  toggle() { this.setVisible(!this.active); }

  setVisible(value) {
    this.active = value;

    document.querySelectorAll('.debug').forEach(e => {
      e.classList.toggle('hidden', !value);
    });
    dbgUI.setVisible(value);
  }

  showTimeline() {
    this.updateTimeline();
    this.show();
    n64js.ui().showTab('timeline-tab');
  }

  updateMemoryView() {
    const addr = this.lastMemoryAccessAddress ?? 0x80000000;
    const pre = this.memoryContent.querySelector('pre');
    pre.replaceChildren(this.makeMemoryAccessRow(addr, 1024));
  }

  refreshLabelSelect() {
    const select = document.querySelector('#cpu #labels');
    const arr = Array.from(this.labelMap.keys());

    arr.sort((a, b) => {
      const aVal = this.labelMap.get(a);
      const bVal = this.labelMap.get(b);
      return aVal.localeCompare(bVal);
    });

    select.replaceChildren();

    for (let address of arr) {
      const label = this.labelMap.get(address);
      const option = document.createElement('option');
      option.value = label;
      option.textContent = label;
      option.dataset.address = address;
      select.append(option);
    }
  }

  onReset() {
    this.restoreLabelMap();
    this.updateCPU();
    this.updateRSP();
  }

  restoreLabelMap() {
    this.labelMap = n64js.getLocalStorageItem('debugLabelMap') || new Map();
    this.refreshLabelSelect();
  }

  storeLabelMap() {
    n64js.setLocalStorageItem('debugLabelMap', this.labelMap);
  }

  /**
   * Constructs an element containing rows of memory values.
   * @param {number} focusAddress The address to focus on.
   * @param {number} contextBytes The number of bytes of context.
   * @param {number=} bytesPerRow The number of bytes per row. Should be a power of two.
   * @param {Map<number,string>=} highlights Colours to highlight addresses with.
   * @return {!HTMLSpanElement}
   */
  makeMemoryAccessRow(focusAddress, contextBytes, bytesPerRow = 64, highlights = null) {
    let s = roundDown(focusAddress, bytesPerRow) - roundDown(contextBytes / 2, bytesPerRow);
    let e = s + contextBytes;

    const rows = document.createElement('span');
    for (let a = s; a < e; a += bytesPerRow) {
      rows.append(toHex(a, 32) + ':');

      for (let o = 0; o < bytesPerRow; o += 4) {
        const curAddress = a + o >>> 0;
        const mem = n64js.hardware().memMap.readMemoryInternal32(curAddress);
        const word = document.createElement('span');
        word.id = `mem-${toHex(curAddress, 32)}`;
        word.textContent = toHex(mem, 32);
        if (highlights && highlights.has(curAddress)) {
          word.style.backgroundColor = highlights.get(curAddress);
        }
        rows.append(' ', word);
      }
      rows.append('\n');
    }
    return rows;
  }

  // access is {reg,offset,mode}
  makeRecentMemoryAccessRow(address, mode) {
    let col = (mode === 'store') ? 'var(--danger-bg)' : 'var(--register-1)';
    if (mode === 'update') {
      col = 'var(--register-2)';
    }

    let highlights = new Map();
    let alignedAddress = (address & ~3) >>> 0;
    highlights.set(alignedAddress, col);
    return this.makeMemoryAccessRow(address, 32, 32, highlights);
  }

  makeLabelColor(address) {
    let i = address >>> 2;  // Lowest bits are always 0
    let hash = (i >>> 16) ^ ((i & 0xffff) * 2803);
    let r = (hash) & 0x1f;
    let g = (hash >>> 5) & 0x1f;
    let b = (hash >>> 10) & 0x1f;
    let h = (hash >>> 15) & 0x3;

    r *= 4;
    g *= 4;
    b *= 4;
    switch (h) {
      case 0: r *= 2; g *= 2; break;
      case 1: g *= 2; b *= 2; break;
      case 2: b *= 2; r *= 2; break;
      default: r *= 2; g *= 2; b *= 2; break;
    }

    // Retain per-address colors while keeping labels legible in either theme.
    const color = '#' + toHex(r, 8) + toHex(g, 8) + toHex(b, 8);
    return `color-mix(in srgb, var(--body-color) 70%, ${color})`;
  }

  makeLabelText(address) {
    return (this.labelMap.get(address) || '').padEnd(20, ' ');
  }

  editLabel(label, address, refresh) {
    // Clicks inside the editor bubble to the label too.
    if (label.querySelector('input')) {
      return;
    }
    const input = document.createElement('input');
    input.className = 'input-mini';
    input.value = this.labelMap.get(address) || '';
    input.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        if (input.value) {
          this.labelMap.set(address, input.value);
        } else {
          this.labelMap.delete(address);
        }
        this.storeLabelMap();
        this.refreshLabelSelect();
        refresh();
      }
    });
    input.addEventListener('blur', () => {
      label.textContent = this.makeLabelText(address);
    });
    label.replaceChildren(input);
    input.focus();
  }

  buildDisassembly(disassembly, pc, state, refresh, fragments = null) {
    const gutter = document.createElement('pre');
    const text = document.createElement('pre');
    let currentInstruction;

    for (const entry of disassembly) {
      const address = entry.instruction.address;
      const isTarget = entry.isJumpTarget || this.labelMap.has(address);
      const line = document.createElement('span');
      line.className = 'dis-line';
      const addressSpan = document.createElement('span');
      addressSpan.className = isTarget ? 'dis-address-target' : 'dis-address';
      addressSpan.textContent = toHex(address, 32) + ':';
      const label = document.createElement('span');
      label.className = 'dis-label';
      label.textContent = this.makeLabelText(address);
      label.style.color = this.makeLabelColor(address);
      label.addEventListener('click', () => this.editLabel(label, address, refresh));
      line.append(addressSpan, `  ${toHex(entry.instruction.opcode, 32)}  `, label);
      // Disassemblers generate markup for register highlighting and jump links.
      line.insertAdjacentHTML('beforeend', entry.disassembly);

      const fragment = fragments?.get(address);
      if (fragment) {
        const link = document.createElement('span');
        link.className = 'dis-fragment-link';
        link.textContent = ` frag - ops=${fragment.opsCompiled} hit=${fragment.executionCount}`;
        link.addEventListener('click', () => {
          logger.log(`<pre>${fragment.getCode()}</pre>`);
        });
        line.append(link);
      }
      if (address === pc) {
        currentInstruction = entry.instruction;
        line.classList.add('dis-line-cur');
      }
      if (isTarget) {
        line.classList.add('dis-line-target');
        addressSpan.style.color = this.makeLabelColor(address);
      }
      text.append(line, document.createElement('br'));

      // FIXME: Add breakpoint support for RSP; retain the existing CPU breakpoint control.
      const breakpoint = document.createElement('span');
      breakpoint.textContent = n64js.breakpoints().isBreakpoint(address) ? '\u2022' : '\u00a0';
      breakpoint.addEventListener('click', () => {
        n64js.breakpoints().toggle(address);
        this.updateCPU();
      });
      gutter.append(breakpoint, document.createElement('br'));
    }

    text.querySelectorAll('.dis-address-jump').forEach(link => {
      const address = parseInt(link.textContent, 16);
      if (this.labelMap.has(address)) {
        link.append(` (${this.labelMap.get(address)})`);
      }
      link.style.color = this.makeLabelColor(address);
      link.addEventListener('click', () => {
        state.disasmAddress = address;
        refresh();
      });
    });
    return { gutter, text, currentInstruction };
  }

  highlightRegisters(text, registerColours) {
    for (const [reg, colour] of registerColours) {
      text.querySelectorAll('.dis-reg-' + reg).forEach(element => {
        element.classList.add('dis-reg-highlight');
        element.style.backgroundColor = colour;
      });
    }
  }

  updateCPU() {
    this.cpu0State.setPC(cpu0.pc);

    // Figure out if we've just stepped by a single instruction. Ergh.
    let opsExecuted = cpu0.getOpsExecuted();
    let isSingleStep = this.lastOpExecuted === (opsExecuted - 1);
    this.lastOpExecuted = opsExecuted;

    const { gutter, text, currentInstruction } = this.buildDisassembly(
      this.cpu0State.disassembleRange(), cpu0.pc, this.cpu0State,
      () => this.updateCPU(), cpu0.hardware.fragmentCache.fragments);
    const registerColours = this.makeRegisterColours(currentInstruction);
    this.highlightRegisters(text, registerColours);

    document.querySelector('#cpu-disasm .dis-recent-memory').replaceChildren(this.makeRecentMemoryAccesses(isSingleStep, currentInstruction, cpu0.calcDebuggerAddress.bind(cpu0)));

    this.cpu0Disassembly.querySelector('.dis-gutter').replaceChildren(gutter);
    this.cpu0Disassembly.querySelector('.dis-view').replaceChildren(text);

    this.cpu0State.updateStatusTable();

    this.cpuTabs[0].replaceChildren(this.cpu0State.makeCop0RegistersTable(registerColours));
    this.cpuTabs[1].replaceChildren(this.cpu0State.makeCop1RegistersTable(registerColours));
  }

  updateRSP() {
    this.rspState.setPC(rsp.pc);

    // Figure out if we've just stepped by a single instruction. Ergh.
    // let opsExecuted = rsp.getOpsExecuted();
    // let isSingleStep = this.lastOpExecuted === (opsExecuted - 1);
    // this.lastOpExecuted = opsExecuted;
    const isSingleStep = true;

    // CPU and RSP continue to share the label map.
    const { gutter, text } = this.buildDisassembly(
      this.rspState.disassembleRange(), rsp.pc, this.rspState, () => this.updateRSP());

    const curInstrDis = disassemble_rsp.disassembleInstruction(rsp.pc, rsp.imem.getU32(rsp.pc));
    const curInstruction = curInstrDis.instruction;
    let registerColours = this.makeRegisterColours(curInstruction);
    this.highlightRegisters(text, registerColours);

    document.querySelector('#rsp-disasm .dis-recent-memory').replaceChildren(this.makeRecentMemoryAccesses(isSingleStep, curInstruction, rsp.calcDebuggerAddress.bind(rsp)));

    this.rspDisassembly.querySelector('.dis-gutter').replaceChildren(gutter);
    this.rspDisassembly.querySelector('.dis-view').replaceChildren(text);

    this.rspState.updateStatusTable();

    this.rspTabs[0].replaceChildren(this.rspState.makeScalarRegistersTable(registerColours));
    this.rspTabs[1].replaceChildren(this.rspState.makeVectorRegistersTable(registerColours));
    this.rspTabs[2].replaceChildren(this.rspState.makeTaskTable());
  }

  /**
   * Makes a map of colours keyed by register name.
   * @param {?Object} instruction The instruction to produce colours for.
   * @return {!Map<string, string>}
   */
  makeRegisterColours(instruction) {
    const availColours = [
      'var(--register-1)',
      'var(--register-2)',
      'var(--register-3)'
    ];

    let registerColours = new Map();
    if (instruction) {
      let nextColIdx = 0;
      for (let i in instruction.srcRegs) {
        if (!registerColours.has(i)) {
          registerColours.set(i, availColours[nextColIdx++]);
        }
      }
      for (let i in instruction.dstRegs) {
        if (!registerColours.has(i)) {
          registerColours.set(i, availColours[nextColIdx++]);
        }
      }
    }
    return registerColours;
  }

  makeRecentMemoryAccesses(isSingleStep, currentInstruction, resolveAccessAddr) {
    const opsExecuted = cpu0.opsExecuted;

    // Keep a small queue showing recent memory accesses
    if (isSingleStep) {
      // Check if we've just stepped over a previous write op, and update the result
      if (this.lastStore) {
        if ((this.lastStore.cycle + 1) === opsExecuted) {
          let updatedElement = this.makeRecentMemoryAccessRow(this.lastStore.address, 'update');
          this.lastStore.element.append(updatedElement);
        }
        this.lastStore = null;
      }

      const access = currentInstruction?.memory;
      if (access) {
        const accessAddr = resolveAccessAddr(currentInstruction.opcode);
        let element = this.makeRecentMemoryAccessRow(accessAddr, access.mode);

        if (access.mode === 'store') {
          this.lastStore = {
            address: accessAddr,
            cycle: opsExecuted,
            element: element,
          };
        }

        this.recentMemoryAccesses.push({ element: element });

        // Nuke anything that happened more than N cycles ago
        //while (this.recentMemoryAccesses.length > 0 && this.recentMemoryAccesses[0].cycle+10 < cycle)
        if (this.recentMemoryAccesses.length > 4) {
          this.recentMemoryAccesses.splice(0, 1);
        }

        this.lastMemoryAccessAddress = accessAddr;
      }
    } else {
      // Clear the recent memory accesses when running.
      this.recentMemoryAccesses = [];
      this.lastStore = null;
    }

    const recent = document.createElement('pre');
    if (this.recentMemoryAccesses.length > 0) {
      // Fade toward the theme's secondary text, keeping old accesses readable.
      const fadingColours = [
        'var(--body-color)',
        'color-mix(in srgb, var(--body-color) 65%, var(--secondary-color))',
        'color-mix(in srgb, var(--body-color) 30%, var(--secondary-color))',
        'var(--secondary-color)',
      ];
      for (let i = 0; i < this.recentMemoryAccesses.length; ++i) {
        let element = this.recentMemoryAccesses[i].element;
        element.style.color = fadingColours[i];
        recent.append(element);
      }
    }

    return recent;
  }

  updateDynarec() {
    let histogram = new Map();
    let maxBucket = 0;

    // Build a flattened list of all fragments
    let fragmentsList = [];
    cpu0.hardware.fragmentCache.fragments.forEach((fragment) => {
      let i = fragment.executionCount > 0 ? Math.floor(Math.log10(fragment.executionCount)) : 0;
      histogram.set(i, (histogram.get(i) || 0) + 1);
      fragmentsList.push(fragment);
      maxBucket = Math.max(maxBucket, i);
    });

    fragmentsList.sort((a, b) => {
      return b.opsCompiled * b.executionCount - a.opsCompiled * a.executionCount;
    });

    const container = document.createElement('div');
    container.className = 'container-fluid';

    // Histogram showing execution counts.
    const histogramRow = document.createElement('div');
    histogramRow.className = 'row';
    const histogramTable = createHeadedTable(['Execution Count', 'Frequency']);
    histogramTable.classList.add('table-nonfluid');
    const histogramBody = histogramTable.createTBody();
    for (let i = 0; i <= maxBucket; i++) {
      const row = histogramBody.insertRow();
      appendCell(row, `< ${10 ** (i + 1)}`);
      appendCell(row, histogram.get(i) || 0);
    }
    histogramRow.append(histogramTable);
    container.append(histogramRow);

    // Table of hot fragments, and the corresponding JS.
    const fragmentRow = document.createElement('div');
    fragmentRow.className = 'row';
    const fragments = document.createElement('div');
    fragments.className = 'col-lg-6';
    fragments.id = 'fragments';
    const code = document.createElement('div');
    code.className = 'col-lg-6';
    code.id = 'fragment-code';
    fragments.append(this.createHotFragmentsTable(fragmentsList, code));
    fragmentRow.append(fragments, code);
    container.append(fragmentRow);

    this.dynarecContent.replaceChildren(container);
  }

  createHotFragmentsTable(fragmentsList, code) {
    const table = createHeadedTable(['Address', 'Execution Count', 'Length', 'ExecCount * Length']);
    const body = table.createTBody();
    const showFragment = fragment => {
      const pre = document.createElement('pre');
      pre.textContent = fragment.getCode();
      code.replaceChildren(pre);
    };

    for (const fragment of fragmentsList.slice(0, 20)) {
      const row = body.insertRow();
      const vals = [
        toString32(fragment.entryPC),
        fragment.executionCount,
        fragment.opsCompiled,
        fragment.executionCount * fragment.opsCompiled
      ];
      for (const value of vals) {
        appendCell(row, value);
      }
      row.addEventListener('click', () => showFragment(fragment));
    }

    if (fragmentsList.length > 0) {
      showFragment(fragmentsList[0]);
    }
    return table;
  }

  updateTimeline() {
    const timeline = n64js.hardware().timeline;

    const panel = this.timelineContent.querySelector('.timeline-panel');
    panel.replaceChildren();

    let minTime = Number.MAX_VALUE;
    let maxTime = 0;
    timeline.tracks.forEach(track => {
      track.events.forEach(e => {
        if (e.start < minTime) {
          minTime = e.start;
        }
        if (e.end > maxTime) {
          maxTime = e.end;
        }
      });
    });

    const duration = maxTime - minTime;
    if (duration <= 0) {
      return;
    }

    const timelineWidth = 4000;
    const rowHeight = 30;

    let baseDepth = 0;
    timeline.tracks.forEach(track => {
      let maxDepth = 0;
      track.events.forEach(e => {
        const left = timelineWidth * (e.start - minTime) / duration;
        const pixels = timelineWidth * (e.end - e.start) / duration;
        const width = (pixels < 1) ? 1 : pixels;

        const top = (baseDepth + e.depth) * rowHeight;
        const height = rowHeight;
        const name = e.name;

        const block = document.createElement('div');
        block.className = 'timeline-block';
        block.style.left = `${left.toFixed(0)}px`;
        block.style.top = `${top.toFixed(0)}px`;
        block.style.width = `${width.toFixed(0)}px`;
        block.style.height = `${height.toFixed(0)}px`;
        const label = document.createElement('div');
        label.className = 'timeline-name';
        label.textContent = name;
        block.append(label);
        panel.append(block);

        if (e.depth > maxDepth) {
          maxDepth = e.depth;
        }
      });
      baseDepth += maxDepth + 1;
    });
  }

  disassemblerDown() {
    this.scrollActiveDisassemblyWindow(+1);
    this.redraw();
  }

  disassemblerUp() {
    this.scrollActiveDisassemblyWindow(-1);
    this.redraw();
  }

  disassemblerPageDown() {
    this.scrollActiveDisassemblyWindow(+16);
    this.redraw();
  }

  disassemblerPageUp() {
    this.scrollActiveDisassemblyWindow(-16);
    this.redraw();
  }

  scrollActiveDisassemblyWindow(amount) {
    const dis = this.activeDisassemblyWindow();
    if (dis) {
      dis.scroll(amount);
    }
  }

  activeDisassemblyWindow() {
    if (this.cpuContent.classList.contains('active')) {
      return this.cpu0State;
    }
    if (this.rspContent.classList.contains('active')) {
      return this.rspState;
    }
    return null;
  }

  redraw() {
    if (!this.active) {
      return;
    }

    if (this.cpuContent.classList.contains('active')) {
      this.updateCPU();
    }

    if (this.rspContent.classList.contains('active')) {
      this.updateRSP();
    }

    if (this.memoryContent.classList.contains('active')) {
      this.updateMemoryView();
    }

    if (this.dynarecContent.classList.contains('active')) {
      this.updateDynarec();
    }

    // The timeline doesn't change while the debugger is active
    // so there's no need to redraw it.
  }
}


class CPUDebugState {
  constructor() {
    /** @type {number} The address to disassemble. */
    this.disasmAddress = 0;

    /** @type {number} The program counter the last time the display was updated. */
    this.lastPC = -1;
  }

  setPC(newPC) {
    // If the pc has changed since the last update, recenter the display (e.g. when we take a branch)
    if (newPC !== this.lastPC) {
      this.disasmAddress = newPC;
      this.lastPC = newPC;
    }
  }

  scroll(offset) {
    this.disasmAddress += offset * 4;
    // TODO: trigger redraw from here.
  }
}

export class R4300DebugState extends CPUDebugState {
  disassembleRange() {
    return disassembleRange(this.disasmAddress - 64, this.disasmAddress + 64, true);
  }

  /**
   * Updates the status register contents and event queue.
   */
  updateStatusTable() {
    setTextContent('#cpu0-status-opsexecuted', cpu0.opsExecuted);
    setTextContent('#cpu0-status-pc', toString32(cpu0.pc));
    setTextContent('#cpu0-status-delaypc', cpu0.delayPC === null ? '-' : toString32(cpu0.delayPC));
    setTextContent('#cpu0-status-epc', toString32(cpu0.getControlU32(cpu0reg.controlEPC)));
    setTextContent('#cpu0-status-cause', toString32(Number(cpu0.moveFromControl(cpu0reg.controlCause) & 0xffff_ffffn)));
    setTextContent('#cpu0-status-count', toString32(Number(cpu0.moveFromControl(cpu0reg.controlCount) & 0xffff_ffffn)));
    setTextContent('#cpu0-status-compare', toString32(cpu0.getControlU32(cpu0reg.controlCompare)));
    setTextContent('#cpu0-status-multhi', toString64(cpu0.getMultHiU64()));
    setTextContent('#cpu0-status-multlo', toString64(cpu0.getMultLoU64()));

    this.updateStatusRegisterRow();
    this.updateMipsInterruptsRow();

    const body = document.querySelector('#cpu0-status-events tbody');
    body.replaceChildren();
    appendCell(body.insertRow(), '\u00a0');
    appendCell(body.insertRow(), 'Events');

    const eq = cpu0.eventQueue;
    let cycles = eq.cyclesToFirstEvent;
    for (let event = eq.firstEvent; event; event = event.next) {
      const row = body.insertRow();
      appendCell(row, event.getName());
      appendCell(row, cycles, 'fixed');
      cycles += event.cyclesToNextEvent;
    }
  }

  updateStatusRegisterRow() {
    const sr = cpu0.getControlU32(cpu0reg.controlStatus);
    setTextContent('#cpu0-status-sr', toString32(sr));

    const ids = {
      '#cpu0-status-sr-ie': r4300.SR_IE,
      '#cpu0-status-sr-exl': r4300.SR_EXL,
      '#cpu0-status-sr-erl': r4300.SR_ERL,
      // ux
      // sx
      // kx
    };
    for (let [id, mask] of Object.entries(ids)) {
      const elem = document.querySelector(id);
      if (!elem) {
        continue;
      }
      const set = (sr & mask) !== 0;
      elem.classList.toggle('cpu0-status-bit-set', set);
    }
  }

  updateMipsInterruptsRow() {
    const miDev = n64js.hardware().miRegDevice;
    const setBits = miDev.intrReg();
    const enabledBits = miDev.intrMaskReg();

    const ids = {
      '#cpu0-status-mi-sp': mi.MI_INTR_SP,
      '#cpu0-status-mi-si': mi.MI_INTR_SI,
      '#cpu0-status-mi-ai': mi.MI_INTR_AI,
      '#cpu0-status-mi-vi': mi.MI_INTR_VI,
      '#cpu0-status-mi-pi': mi.MI_INTR_PI,
      '#cpu0-status-mi-dp': mi.MI_INTR_DP,
    }

    for (let [id, mask] of Object.entries(ids)) {
      const elem = document.querySelector(id);
      if (!elem) {
        continue;
      }
      const set = (setBits & mask) !== 0;
      const enabled = (enabledBits & mask) !== 0;
      elem.classList.toggle('cpu0-status-bit-enabled', enabled);
      elem.classList.toggle('cpu0-status-bit-set', set);
    }
  }

  /**
   * Makes a table of co-processor 0 registers.
   * @param {!Map<string, string>} registerColours Register colour map.
   * @return {!HTMLTableElement}
   */
  makeCop0RegistersTable(registerColours) {
    const table = createRegisterTable();
    const body = table.tBodies[0];
    const kRegistersPerRow = 2;

    for (let i = 0; i < 32; i += kRegistersPerRow) {
      const row = body.insertRow();
      for (let r = 0; r < kRegistersPerRow; ++r) {
        const name = cop0gprNames[i + r];
        const colour = registerColours.get(name);
        appendCell(row, name, '', colour);
        appendCell(row, toString64(cpu0.getRegU64(i + r)), 'fixed', colour);
      }
    }
    return table;
  }

  /**
   * Makes a table of co-processor 1 registers.
   * @param {!Map<string, string>} registerColours Register colour map.
   * @return {!HTMLTableElement}
   */
  makeCop1RegistersTable(registerColours) {
    const table = createRegisterTable();
    const body = table.tBodies[0];

    for (let i = 0; i < 32; ++i) {
      const name = cop1RegisterNames[i];
      const row = body.insertRow();
      appendCell(row, name);
      const regIdx32 = cpu1.copRegIdx32(i);
      const showDouble = cpu1.fullMode || (i & 1) === 0;
      const word = appendCell(row, toString32(cpu1.loadU32(regIdx32)), 'fixed fp-w');
      const single = appendCell(row, cpu1.loadF32(regIdx32), 'fixed fp-s');
      const double = showDouble
        ? appendCell(row, cpu1.loadF64(cpu1.copRegIdx64(i)), 'fixed fp-d')
        : appendCell(row, '');

      if (registerColours.has(name)) {
        row.style.backgroundColor = registerColours.get(name);
      } else if (registerColours.has(name + '-w')) {
        word.style.backgroundColor = registerColours.get(name + '-w');
      } else if (registerColours.has(name + '-s')) {
        single.style.backgroundColor = registerColours.get(name + '-s');
      } else if (registerColours.has(name + '-d') && showDouble) {
        double.style.backgroundColor = registerColours.get(name + '-d');
      }
    }
    return table;
  }
}

class RSPDebugState extends CPUDebugState {
  disassembleRange() {
    return disassemble_rsp.disassembleRange(rsp.imem, this.disasmAddress - 64, this.disasmAddress + 64, true);
  }

  updateStatusTable() {
    setTextContent('#rsp-status-halted', rsp.halted);
    setTextContent('#rsp-status-pc', toString32(rsp.pc));
    setTextContent('#rsp-status-delaypc', toString32(rsp.delayPC));
    setTextContent('#rsp-status-nextpc', toString32(rsp.nextPC));
    setTextContent('#rsp-status-branchtarget', toString32(rsp.branchTarget));
    setTextContent('#rsp-status-vco', toString16(rsp.VCO));
    setTextContent('#rsp-status-vcc', toString16(rsp.VCC));
    setTextContent('#rsp-status-vce', toString8(rsp.VCE));
  }

  /**
   * Makes a table of the scalar registers.
   * @param {!Map<string, string>} registerColours Register colour map.
   * @return {!HTMLTableElement}
   */
  makeScalarRegistersTable(registerColours) {
    const table = createRegisterTable();
    const body = table.tBodies[0];
    const kRegistersPerRow = 2;

    for (let i = 0; i < 32; i += kRegistersPerRow) {
      const row = body.insertRow();
      for (let r = 0; r < kRegistersPerRow; ++r) {
        const name = disassemble_rsp.gprNames[i + r];
        const colour = registerColours.get(name);
        appendCell(row, name, '', colour);
        appendCell(row, toString32(rsp.getRegU32(i + r)), 'fixed', colour);
      }
    }
    return table;
  }

  /**
   * Makes a table of the vector registers.
   * @param {!Map<string, string>} registerColours Register colour map.
   * @return {!HTMLTableElement}
   */
  makeVectorRegistersTable(registerColours) {
    const table = createRegisterTable();
    const body = table.tBodies[0];

    for (let r = 0; r < 32; r++) {
      const row = body.insertRow();
      const name = `V${r}`;
      appendCell(row, name);
      for (let el = 0; el < 8; ++el) {
        // FIXME: make this work with vector registers.
        appendCell(row, toHex(rsp.getVecU16(r, el), 16), 'fixed', registerColours.get(name));
      }
    }
    return table;
  }

  /**
   * Makes a table of the RSP task state.
   * @return {!HTMLTableElement}
   */
  makeTaskTable() {
    const kTaskOffset = 0x0fc0;
    const kTaskLength = 0x40;
    const taskMem = n64js.hardware().sp_mem.subRegion(kTaskOffset, kTaskLength);
    const table = createRegisterTable();
    const body = table.tBodies[0];

    for (let i = 0; i < kTaskLength; i += 4) {
      const row = body.insertRow();
      appendCell(row, TaskOffsets.nameOf(i));
      appendCell(row, toHex(taskMem.getU32(i), 32), 'fixed');
    }
    return table;
  }
}

function roundDown(x, a) {
  return x & ~(a - 1);
}

function setTextContent(id, text) {
  const elem = document.querySelector(id);
  if (elem) {
    elem.textContent = text;
  }
}

function createRegisterTable() {
  const table = document.createElement('table');
  table.className = 'register-table';
  table.createTBody();
  return table;
}

function appendCell(row, text, className = '', colour) {
  const cell = row.insertCell();
  cell.textContent = text;
  cell.className = className;
  if (colour !== undefined) {
    cell.style.backgroundColor = colour;
  }
  return cell;
}

function createHeadedTable(columns) {
  const table = document.createElement('table');
  table.className = 'table table-condensed';
  const row = table.createTHead().insertRow();
  for (const name of columns) {
    const heading = document.createElement('th');
    heading.textContent = name;
    row.append(heading);
  }
  return table;
}
