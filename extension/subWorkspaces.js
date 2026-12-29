// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Keeps track of which workspaces are side rooms of another one, and numbers only the others.

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { isWorkspaceAlive } from './liveness.js';

const NUMBERED_KEYS = 12;

function allWorkspaces() {
    const manager = global.workspace_manager;
    return Array.from({ length: manager.get_n_workspaces() }, (_, i) => manager.get_workspace_by_index(i));
}

// Mutter lists windows on fixed displays in every workspace.
export function isWorkspaceEmpty(workspace) {
    const primaryOnly = Meta.prefs_get_workspaces_only_on_primary();
    return workspace.list_windows().every(w => primaryOnly && !w.is_on_primary_monitor());
}

// A maximized window or an overflowing one gets a workspace of its own, next to where it came
// from. To GNOME that is a workspace like any other; here it belongs to its home and takes no
// number, so maximizing a window never changes where Super+3 leads.
export class SubWorkspaces {
    constructor() {
        // Workspace -> { home }, one shared object per home and its sub-workspaces.
        this._groups = new WeakMap();
        this._overriddenKeys = [];
        this.onChanged = null;
        this.insertWorkspace = null;
    }

    // The workspace itself, when it is nobody's sub-workspace.
    homeOf(workspace) {
        const group = this._groups.get(workspace);
        if (!group) return workspace;
        // GNOME prunes a home that emptied, and the first one left takes its place and number.
        if (!isWorkspaceAlive(group.home))
            group.home = allWorkspaces().find(ws => this._groups.get(ws) === group) ?? workspace;
        return group.home;
    }

    isSub(workspace) {
        return this.homeOf(workspace) !== workspace;
    }

    subsOf(home) {
        return allWorkspaces().filter(ws => ws !== home && this.homeOf(ws) === home);
    }

    numbered() {
        return allWorkspaces().filter(ws => !this.isSub(ws));
    }

    adopt(home, workspace) {
        this._groupOf(home).home = home;
        this._groups.set(workspace, this._groupOf(home));
        this.onChanged?.();
    }

    promote(workspace) {
        this._groupOf(workspace).home = workspace;
        this.onChanged?.();
    }

    release(workspace) {
        this._groups.delete(workspace);
        this.onChanged?.();
    }

    // Once left empty it is an ordinary workspace again: GNOME may keep it as the spare last one.
    releaseEmptied() {
        for (const workspace of allWorkspaces()) {
            if (this.isSub(workspace) && !workspace.active && isWorkspaceEmpty(workspace))
                this.release(workspace);
        }
    }

    // A gap inside a home and its sub-workspaces is no place for a new one.
    insertionIndex(index) {
        const workspaces = allWorkspaces();
        while (index < workspaces.length && this.isSub(workspaces[index])) index++;
        return index;
    }

    // Pressing the number of the home already in view walks through its sub-workspaces.
    targetForNumber(number, cycle) {
        const home = this.numbered()[number - 1];
        const active = global.workspace_manager.get_active_workspace();
        if (!home || !cycle || this.homeOf(active) !== home) return home ?? null;

        const stops = [home, ...this.subsOf(home)];
        return stops[(stops.indexOf(active) + 1) % stops.length];
    }

    // A home and its sub-workspaces count as one step, or the window would only land in a side
    // room and be sent straight back. Null when there is nothing further that way.
    nextHome(direction) {
        const active = global.workspace_manager.get_active_workspace();
        let workspace = active;
        for (;;) {
            const next = workspace.get_neighbor(direction);
            if (!next || next === workspace) return null;
            if (!this.isSub(next) && next !== this.homeOf(active)) return next;
            workspace = next;
        }
    }

    // Moving a window off the front makes room there, as in the shell. Its own way of doing that
    // shifts every window one workspace over, which would tear the groups apart.
    _prependHome(direction) {
        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        const towardsFront = direction === (rtl ? Meta.MotionDirection.RIGHT : Meta.MotionDirection.LEFT);
        if (!towardsFront || !Meta.prefs_get_dynamic_workspaces() || Main.wm._isWorkspacePrepended) return null;
        Main.wm._isWorkspacePrepended = true;
        return this.insertWorkspace?.(0) ?? null;
    }

    _targetTowards(direction) {
        return this.nextHome(direction) ?? this._prependHome(direction) ??
            global.workspace_manager.get_active_workspace();
    }

    enableKeys() {
        this._overrideMoveKey('left', Meta.MotionDirection.LEFT);
        this._overrideMoveKey('right', Meta.MotionDirection.RIGHT);
        for (let number = 1; number <= NUMBERED_KEYS; number++) {
            this._overrideKey('switch', number, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
            this._overrideKey('move', number, Shell.ActionMode.NORMAL);
        }
    }

    _overrideKey(action, number, modes) {
        this._overrideHandler(action, number, modes, () => this.targetForNumber(number, action === 'switch'));
    }

    _overrideMoveKey(side, direction) {
        this._overrideHandler('move', side, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, window => {
            const stuck = window.is_always_on_all_workspaces() ||
                (Meta.prefs_get_workspaces_only_on_primary() && !window.is_on_primary_monitor());
            return stuck ? null : this._targetTowards(direction);
        });
    }

    // The shell's own handler still does the switching; it only gets told the real position.
    _overrideHandler(action, suffix, modes, pickTarget) {
        const name = `${action}-to-workspace-${suffix}`;
        Main.wm.setCustomKeybindingHandler(name, modes, (display, window, event, _binding) => {
            const target = pickTarget(window);
            if (!target) return;
            const binding = { get_name: () => `${action}-to-workspace-${target.index() + 1}` };
            Main.wm._showWorkspaceSwitcher(display, window, event, binding);
        });
        this._overriddenKeys.push({ name, modes });
    }

    destroy() {
        for (const { name, modes } of this._overriddenKeys)
            Main.wm.setCustomKeybindingHandler(name, modes, Main.wm._showWorkspaceSwitcher.bind(Main.wm));
        this._overriddenKeys = [];
        this._groups = new WeakMap();
    }

    _groupOf(workspace) {
        if (!this._groups.has(workspace)) this._groups.set(workspace, { home: workspace });
        return this._groups.get(workspace);
    }
}
