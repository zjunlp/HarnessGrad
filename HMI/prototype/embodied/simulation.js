/* Deterministic teaching simulation: four-neighbour cart, unit edge cost, single-cell cargo. */
(function (scope) {
    "use strict";
    const ROWS = "ABCDEF";
    const WIDTH = 9;
    const FIXED = ["C5", "E5"];
    const TRAY = "D9";
    const DOCK = "D1";
    const OFFSETS = [[1, 0], [0, -1], [0, 1], [-1, 0]];
    function xy(cell) { return [Number(cell.slice(1)) - 1, ROWS.indexOf(cell[0])]; }
    function name(x, y) { return ROWS[y] + String(x + 1); }
    function route(start, goal, blocked) {
        const queue = [start], parent = new Map([[start, null]]);
        for (let k = 0; k < queue.length; k++) {
            const cell = queue[k];
            if (cell === goal) {
                const cells = [];
                for (let now = cell; now !== start; now = parent.get(now))
                    cells.push(now);
                return cells.reverse();
            }
            const [x, y] = xy(cell);
            for (const [dx, dy] of OFFSETS) {
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || nx >= WIDTH || ny < 0 || ny >= ROWS.length)
                    continue;
                const next = name(nx, ny);
                if (!blocked.has(next) && !parent.has(next)) {
                    parent.set(next, cell);
                    queue.push(next);
                }
            }
        }
        return null;
    }
    class Simulation {
        constructor() { this.reset(); }
        reset() {
            this.episode = (this.episode || 0) + 1;
            this.revision = (this.revision || 0) + 1;
            this.sceneVersion = 1;
            this.planNumber = 0;
            this.target = "B";
            this.position = DOCK;
            this.carrying = null;
            this.boxes = { A: "B3", B: "D3" };
            this.blocker = "B7";
            this.receipts = [];
            this.plan = null;
            this.phase = "待规划";
            this.planRoute();
        }
        id(suffix) { return "EMB:E" + this.episode + ":" + suffix; }
        blockSet() {
            const other = this.target === "A" ? "B" : "A";
            return new Set([...FIXED, this.blocker, this.boxes[other]]);
        }
        invalidate() {
            this.sceneVersion++;
            this.revision++;
            this.phase = this.plan ? "计划已失效" : "待规划";
        }
        selectTarget(id) {
            if (!["A", "B"].includes(id) || id === this.target || this.carrying || this.phase === "已送达" || this.boxes[id] === TRAY)
                return false;
            this.target = id;
            this.invalidate();
            return true;
        }
        canPlaceBlocker(cell) {
            return typeof cell === "string" && /^[A-F][1-9]$/.test(cell) &&
                this.phase !== "已送达" && ![this.position, this.blocker, TRAY, ...FIXED, ...Object.values(this.boxes)].includes(cell);
        }
        moveBlocker(next = this.blocker === "D5" ? "B7" : "D5") {
            if (!this.canPlaceBlocker(next))
                return false;
            this.blocker = next;
            this.invalidate();
            return true;
        }
        planRoute() {
            if (this.boxes[this.target] === TRAY && !this.carrying) {
                this.phase = "已送达";
                return false;
            }
            const actions = [], blocked = this.blockSet();
            if (blocked.has(TRAY)) {
                this.plan = null;
                this.phase = "托盘已占用";
                this.revision++;
                return false;
            }
            let cursor = this.position;
            const walk = dest => {
                const cells = route(cursor, dest, blocked);
                if (cells === null)
                    return false;
                for (const at of cells) {
                    actions.push({ kind: "move", from: cursor, to: at });
                    cursor = at;
                }
                return true;
            };
            if (!this.carrying && !walk(this.boxes[this.target]))
                return this.noRoute();
            if (!this.carrying)
                actions.push({ kind: "pick", from: cursor, to: cursor });
            if (!walk(TRAY))
                return this.noRoute();
            actions.push({ kind: "place", from: cursor, to: cursor });
            this.plan = { id: this.id("PLAN-" + ++this.planNumber), sceneVersion: this.sceneVersion,
                target: this.target, start: this.position, startCarrying: this.carrying, blocker: this.blocker,
                cursor: 0, actions };
            this.phase = "待确认";
            this.revision++;
            return true;
        }
        noRoute() {
            this.plan = null;
            this.phase = "无可行路线";
            this.revision++;
            return false;
        }
        fresh() { return !!this.plan && this.plan.sceneVersion === this.sceneVersion; }
        confirm() {
            if (!this.fresh() || this.phase !== "待确认")
                return false;
            this.phase = "已确认";
            this.revision++;
            return true;
        }
        step() {
            if (!this.fresh() || !["已确认", "暂停"].includes(this.phase))
                return false;
            const p = this.plan, action = p.actions[p.cursor];
            if (!action || this.position !== action.from)
                return false;
            if (action.kind === "move") {
                if (this.blockSet().has(action.to))
                    return false;
                this.position = action.to;
                if (this.carrying)
                    this.boxes[this.carrying] = this.position;
            }
            else if (action.kind === "pick") {
                if (this.carrying || this.position !== this.boxes[this.target])
                    return false;
                this.carrying = this.target;
            }
            else {
                if (this.carrying !== this.target || this.position !== TRAY)
                    return false;
                this.boxes[this.target] = TRAY;
                this.carrying = null;
            }
            p.cursor++;
            this.revision++;
            const step = this.receipts.length + 1;
            this.receipts.push({ id: this.id("STEP-" + step), step, planId: p.id, sceneVersion: this.sceneVersion,
                target: this.target, kind: action.kind, from: action.from, to: action.to, carrying: this.carrying });
            this.phase = p.cursor === p.actions.length ? "已送达" : "已确认";
            return true;
        }
        pause() { if (this.phase === "已确认") {
            this.phase = "暂停";
            this.revision++;
        } }
        context(selection, frame = 0) {
            const scene = { id: this.id("SCENE"), label: "当前仿真观测", sceneVersion: this.sceneVersion,
                cart: this.position, carrying: this.carrying, blocker: this.blocker, tray: TRAY, fixed: [...FIXED] };
            const boxes = ["A", "B"].map(box => ({ id: this.id("BOX-" + box), label: "样品箱 " + box,
                box, cell: this.boxes[box], selected: box === this.target }));
            const evidence = [scene, ...boxes];
            let preview = null;
            if (this.plan) {
                const stop = Math.min(this.plan.actions.length, Math.max(0, Number.isInteger(frame) ? frame : 0));
                const action = this.plan.actions[stop - 1];
                preview = { step: stop, projectedCell: action ? action.to : this.plan.start, kind: action ? action.kind : "start" };
                evidence.push({ id: this.plan.id, label: "路径计划 " + this.planNumber, valid: this.fresh(),
                    plannedActions: this.plan.actions.length, completedActions: this.plan.cursor, preview });
            }
            for (const step of this.receipts.slice(-40))
                evidence.push({ ...step, label: "执行回执 " + step.step });
            return { schema: "embodied-review/v1", revision: this.revision, episode: this.episode,
                selection: evidence.some(x => x.id === selection) ? selection : this.id("BOX-" + this.target),
                simulation: "二维离散教学仿真，四邻域移动，每步占一格", scene, boxes, target: this.target,
                phase: this.phase, preview, plan: this.plan ? JSON.parse(JSON.stringify(this.plan)) : null,
                totalExecuted: this.receipts.length, receipts: this.receipts.slice(-40).map(x => ({ ...x })), evidence };
        }
    }
    scope.Embodied = { Simulation, xy, name, FIXED, TRAY, WIDTH, ROWS };
    if (typeof module !== "undefined" && module.exports)
        module.exports = scope.Embodied;
})(globalThis);
