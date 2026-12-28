// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Makes the switch between a home and its sub-workspaces one motion over a still background.

import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspaceAnimation from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

import { isWindowAlive } from './liveness.js';
import { getAnimationsEnabled, monotonicNow } from './timing.js';

// A switch that starts this soon after another one was cut short is the same motion turning back.
const TURN_BACK_MS = 50;

// The window rides on the shell's own size animation, so it has to move on the same curve.
const GROWTH_MODE = Clutter.AnimationMode.EASE_OUT_QUAD;

const frameScale = (rect, frame) => [rect.width / frame.width, rect.height / frame.height];

export class SubWorkspaceTransitions {
    constructor(subWorkspaces, injectionManager) {
        this._subWorkspaces = subWorkspaces;
        // What the switch about to start should show; only set while it is being activated.
        this._request = null;
        this._current = null;
        this._interrupted = null;

        this._patchController(injectionManager);
    }

    // The window grows or shrinks from one rect to the other while the workspaces pass below it.
    // With `hold`, the windows left behind keep their size and place until they are out of sight.
    resizeAcross(window, { from, to, hold = false }, activate) {
        this._withRequest({ window, from, to, hold }, activate);
    }

    // The workspace being entered lies still, and the one being left slides off it.
    uncover(activate) {
        this._withRequest({ uncover: true }, activate);
    }

    _withRequest(request, activate) {
        this._request = request;
        try {
            activate();
        } finally {
            this._request = null;
        }
    }

    _patchController(injectionManager) {
        const transitions = this;
        const proto = WorkspaceAnimation.WorkspaceAnimationController.prototype;

        injectionManager.overrideMethod(proto, 'animateSwitch', originalMethod => {
            return function (from, to, ...args) {
                const family = transitions._familySwitch(from, to);
                if (family?.request?.window) this.movingWindow = family.request.window;
                originalMethod.call(this, from, to, ...args);
                // With animations off the shell is already done with the switch here.
                if (family && this._switchData) transitions._dress(this._switchData, family);
            };
        });
        injectionManager.overrideMethod(proto, '_finishWorkspaceSwitch', originalMethod => {
            return function (switchData, ...args) {
                transitions._leave(switchData);
                originalMethod.call(this, switchData, ...args);
            };
        });
    }

    _familySwitch(fromIndex, toIndex) {
        if (!getAnimationsEnabled() || St.Settings.get().reduced_motion === St.ReducedMotion.REDUCE) return null;
        const manager = global.workspace_manager;
        const from = manager.get_workspace_by_index(fromIndex);
        const to = manager.get_workspace_by_index(toIndex);
        if (this._subWorkspaces.homeOf(from) !== this._subWorkspaces.homeOf(to)) return null;
        return { from, to, request: this._request };
    }

    _dress(switchData, { from, to, request }) {
        const turnedBack = this._takeInterrupted(from, to);
        this._current = { switchData, from, to, held: [], windowClone: null };

        for (const monitorGroup of switchData.monitors) {
            if (request?.window) this._resizeClone(monitorGroup, request, turnedBack);
            else if (request?.uncover) this._keepStill(monitorGroup, to);
            this._stillBackground(monitorGroup);
            for (const group of monitorGroup._workspaceGroups) this._followActors(group);
            if (turnedBack) this._startFrom(monitorGroup, turnedBack.progress, from, to);
        }
        if (request?.hold) this._hold(from);
    }

    // Both workspaces show the same wallpaper, so one copy that stays put looks like the desktop.
    _stillBackground(monitorGroup) {
        const groups = monitorGroup._workspaceGroups;
        const background = new WorkspaceAnimation.WorkspaceBackground(groups[0].workspace, monitorGroup._monitor);
        monitorGroup.insert_child_at_index(background, 0);
        for (const group of groups) group._background?.hide();
    }

    _keepStill(monitorGroup, workspace) {
        const group = monitorGroup._workspaceGroups.find(g => g.workspace === workspace);
        const container = monitorGroup._container;
        container.set_child_below_sibling(group, null);
        const follow = () => {
            group.translation_x = -(container.x + group.x);
            group.translation_y = -(container.y + group.y);
        };
        monitorGroup.connect('notify::progress', follow);
        follow();
    }

    // A window that was just given a new size only lands in its place once the client has drawn it.
    _followActors(group) {
        for (const { windowActor, clone } of group._windowRecords) {
            // A miniature's clone is placed by its own rules.
            if (windowActor.scale_x !== 1 || clone.scale_x !== 1) continue;
            const { x, y } = group._monitor;
            windowActor.connectObject(
                'notify::x', () => { clone.x = windowActor.x - x; },
                'notify::y', () => { clone.y = windowActor.y - y; }, clone);
        }
    }

    _resizeClone(monitorGroup, request, turnedBack) {
        const { window } = request;
        // The shell draws the moving window in a group of its own, above the workspaces.
        const [, stickyGroup] = monitorGroup.get_children();
        monitorGroup.get_transition('progress')?.set_progress_mode(GROWTH_MODE);
        const record = stickyGroup._windowRecords.find(r => r.windowActor.meta_window === window);
        if (!record) return;
        const { windowActor, clone } = record;
        // The client hasn't drawn its new size yet, so the shell's own animation is still to come.
        if (windowActor.__animationInfo?.frozen) return;

        const frame = window.get_frame_rect();
        const monitor = monitorGroup._monitor;
        const inset = { x: frame.x - windowActor.x, y: frame.y - windowActor.y };
        const placed = rect => {
            const [scale_x, scale_y] = frameScale(rect, frame);
            return { x: rect.x - monitor.x - inset.x * scale_x, y: rect.y - monitor.y - inset.y * scale_y, scale_x, scale_y };
        };

        const from = turnedBack?.rect ?? request.from ?? frame;
        const to = request.to ?? frame;
        const timing = { duration: WorkspaceAnimation.WINDOW_ANIMATION_TIME, mode: GROWTH_MODE };
        clone.set(placed(from));
        clone.ease({ ...placed(to), ...timing });
        this._current.windowClone = { clone, inset, monitor, frame };

        if (windowActor.__animationInfo) this._resizeOldPicture(windowActor.__animationInfo, from, to, timing);
    }

    // The shell fades the old picture out on top, and it has to land in the same place.
    _resizeOldPicture({ clone: picture, oldRect }, from, to, timing) {
        const placed = rect => {
            const [scale_x, scale_y] = frameScale(rect, oldRect);
            return { x: rect.x, y: rect.y, scale_x, scale_y };
        };
        picture.remove_all_transitions();
        picture.set({ ...placed(from), opacity: 255 });
        picture.ease({ ...placed(to), opacity: 0, ...timing });
    }

    _startFrom(monitorGroup, progress, from, to) {
        const start = monitorGroup.getWorkspaceProgress(from);
        const end = monitorGroup.getWorkspaceProgress(to);
        const value = start + (end - start) * progress;
        monitorGroup.get_transition('progress')?.set_from(value);
        monitorGroup.progress = value;
    }

    // Frozen, a window keeps showing what it last drew while its real frame is laid out anew.
    _hold(workspace) {
        for (const window of workspace.list_windows()) {
            const actor = window.get_compositor_private();
            if (!actor || window.is_on_all_workspaces()) continue;
            actor.freeze();
            this._current.held.push(window);
        }
    }

    _release(held) {
        for (const window of held) {
            if (isWindowAlive(window)) window.get_compositor_private()?.thaw();
        }
    }

    _leave(switchData) {
        const current = this._current;
        if (current?.switchData !== switchData) return;
        this._current = null;
        this._release(current.held);

        const [monitorGroup] = switchData.monitors;
        const start = monitorGroup.getWorkspaceProgress(current.from);
        const end = monitorGroup.getWorkspaceProgress(current.to);
        const progress = (monitorGroup.progress - start) / (end - start);
        if (progress < 1)
            this._interrupted = { ...current, progress, rect: this._visibleRect(current.windowClone), at: monotonicNow() };
    }

    _visibleRect(windowClone) {
        if (!windowClone) return null;
        const { clone, inset, monitor, frame } = windowClone;
        return {
            x: clone.x + monitor.x + inset.x * clone.scale_x,
            y: clone.y + monitor.y + inset.y * clone.scale_y,
            width: frame.width * clone.scale_x,
            height: frame.height * clone.scale_y,
        };
    }

    _takeInterrupted(from, to) {
        const interrupted = this._interrupted;
        this._interrupted = null;
        if (!interrupted || interrupted.from !== to || interrupted.to !== from ||
            monotonicNow() - interrupted.at > TURN_BACK_MS) return null;
        return { progress: 1 - interrupted.progress, rect: interrupted.rect };
    }

    // The injections are undone by their manager, before this is called.
    destroy() {
        if (this._current) Main.wm._workspaceAnimation.cancelSwitchAnimation();
        this._release(this._current?.held ?? []);
        this._current = null;
        this._interrupted = null;
    }
}
