// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Brings windows that overflowed to a sub-workspace back home once there is room for them.

import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Logger from './logger.js';
import * as WindowState from './windowState.js';
import * as constants from './constants.js';
import { moveWindowToWorkspace } from './workspaceMove.js';

export class Homecoming {
    constructor(ext) {
        this._ext = ext;
        this._timeoutId = 0;
    }

    get _windowing() {
        return this._ext.windowingManager;
    }

    // Anything that could have made room asks for this; the check waits until things settle.
    queue() {
        if (this._timeoutId) return;
        this._timeoutId = this._ext._timeoutRegistry.add(constants.HOMECOMING_DELAY_MS, () => {
            // An open overview would turn this into a poll; it asks again once it is hidden.
            if (this._isBusy() && !Main.overview.visible) return GLib.SOURCE_CONTINUE;
            this._timeoutId = 0;
            if (!Main.overview.visible) this._bringHome();
            return GLib.SOURCE_REMOVE;
        }, 'homecoming');
    }

    _isBusy() {
        return global.display.is_grabbed() || this._ext._overflowInProgress ||
            this._ext.windowHandler.isEvaluating || Main.wm._workspaceAnimation._switchData !== null;
    }

    _bringHome() {
        const { subWorkspaces } = this._windowing;
        for (const home of subWorkspaces.numbered()) {
            if (!this._ext.isMosaicEnabledForWorkspace(home)) continue;
            for (const sub of subWorkspaces.subsOf(home)) {
                // Nothing leaves from under the user's eyes; leaving the workspace asks again.
                if (!sub.active) this._bringHomeFrom(sub, home);
            }
        }
    }

    _bringHomeFrom(sub, home) {
        const candidates = sub.list_windows()
            .filter(w => this._overflowed(w, sub))
            .sort((a, b) => (WindowState.get(a, 'addedTime') ?? 0) - (WindowState.get(b, 'addedTime') ?? 0));

        const moved = candidates.filter(window => this._tryHome(window, home));
        for (const monitor of new Set(moved.map(w => w.get_monitor())))
            this._ext.tilingManager.retileWithAllocation(sub, monitor);
    }

    _overflowed(window, sub) {
        return !window.is_on_all_workspaces() && !this._windowing.isExcluded(window) &&
            !this._windowing.isMaximizedOrFullscreen(window) &&
            !this._windowing.hasSacredWindow(sub, window.get_monitor()) &&
            !this._ext.edgeTilingManager.isEdgeTiled(window) &&
            !['arrivalPending', 'movedByOverflow', 'sacredRestore', 'unmaximizing'].some(state => WindowState.get(window, state));
    }

    _companyOf(window, home) {
        return this._windowing.getMosaicOccupants(home, window.get_monitor())
            .filter(w => w !== window).map(w => w.get_id()).sort((a, b) => a - b).join();
    }

    // Sent away again as soon as it came, and by the very same windows, it would only go back and
    // forth; it stays out until the company there changes.
    noteOverflow(window, origin) {
        const cameHome = WindowState.get(window, 'cameHome');
        if (!cameHome || GLib.get_monotonic_time() - cameHome.at > constants.HOMECOMING_BOUNCE_US) return;
        if (cameHome.company === this._companyOf(window, origin))
            WindowState.set(window, 'bouncedFrom', cameHome.company);
    }

    _tryHome(window, home) {
        const monitor = window.get_monitor();
        const company = this._companyOf(window, home);
        // An emptied home is about to be taken over by its sub-workspace, windows and all.
        if (!company || WindowState.get(window, 'bouncedFrom') === company) return false;
        if (!this._ext.tilingManager.fitsUnused(window, home, monitor)) return false;

        Logger.log(`[HOMECOMING] There is room for window ${window.get_id()} on WS-${home.index()} again`);
        WindowState.set(window, 'cameHome', { company, at: GLib.get_monotonic_time() });
        // Its place is settled here, so the arrival must not be evaluated as a new window's.
        WindowState.set(window, 'movedByOverflow', true);
        moveWindowToWorkspace(window, home, 'homecoming');
        WindowState.remove(window, 'arrivalPending');
        this._ext.tilingManager.retileWithAllocation(home, monitor);
        return true;
    }

    destroy() {
        if (this._timeoutId) this._ext._timeoutRegistry?.remove(this._timeoutId);
        this._timeoutId = 0;
    }
}
