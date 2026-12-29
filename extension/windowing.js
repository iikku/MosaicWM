// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Window management utilities and workspace operations

import * as Logger from './logger.js';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspaceSwitcherPopup from 'resource:///org/gnome/shell/ui/workspaceSwitcherPopup.js';
import { afterWorkspaceSwitch } from './timing.js';

import * as constants from './constants.js';
import { SubWorkspaces, isWorkspaceEmpty } from './subWorkspaces.js';
import { TileZone, ZONE_SIDE, SIDE_ZONES } from './constants.js';
import * as WindowState from './windowState.js';
import { moveWindowToWorkspace } from './workspaceMove.js';
import { isWindowAlive, isWorkspaceAlive } from './liveness.js';
import { MosaicConstraints } from './mosaicConstraint.js';

const BLACKLISTED_WM_CLASSES = [
    'org.gnome.Screenshot',
    'Gnome-screenshot',
];

import GObject from 'gi://GObject';

function isOnFixedDisplay(window, primaryOnly) {
    return primaryOnly && !window.is_on_primary_monitor();
}

export const WindowingManager = GObject.registerClass({
    GTypeName: 'MosaicWindowingManager',
}, class WindowingManager extends GObject.Object {
    _init() {
        super._init();
        this._edgeTilingManager = null;
        this._animationsManager = null;
        this._tilingManager = null;
        this._timeoutRegistry = null;
        this._overflowStartCallback = null;
        this._overflowEndCallback = null;

        // Cache for getMonitorWorkspaceWindows; cleared when each tiling operation begins
        // WeakMap<Workspace, Map<String, Window[]>>
        this._windowsCache = new WeakMap();

        // Workspaces added on top of the user's fixed count
        this._temporaryWorkspaces = new Set();
        this._emptiedCheckId = 0;

        this.subWorkspaces = new SubWorkspaces();
        this.subWorkspaces.enableKeys();
        this.transitions = null;
        this.homecoming = null;
        this._activeWorkspaceChangedId = global.workspace_manager.connect(
            'active-workspace-changed', () => this.queueEmptiedCheck());
    }

    setEdgeTilingManager(manager) {
        this._edgeTilingManager = manager;
    }

    setAnimationsManager(manager) {
        this._animationsManager = manager;
    }

    setTilingManager(manager) {
        this._tilingManager = manager;
    }

    setTimeoutRegistry(registry) {
        this._timeoutRegistry = registry;
    }

    setOverflowCallbacks(startCallback, endCallback) {
        this._overflowStartCallback = startCallback;
        this._overflowEndCallback = endCallback;
    }

    getTimestamp() {
        return global.get_current_time();
    }

    getWorkspace() {
        return global.workspace_manager.get_active_workspace();
    }

    invalidateWindowsCache() {
        this._cacheVersion = (this._cacheVersion || 0) + 1;
    }

    getMonitorWorkspaceWindows(workspace, monitor, allow_unrelated) {
        if (!workspace) return [];

        let workspaceCache = this._windowsCache.get(workspace);
        if (!workspaceCache || workspaceCache._version !== this._cacheVersion) {
            workspaceCache = new Map();
            workspaceCache._version = this._cacheVersion;
            this._windowsCache.set(workspace, workspaceCache);
        }

        const cacheKey = `${monitor}-${allow_unrelated ? 1 : 0}`;
        if (workspaceCache.has(cacheKey)) {
            return workspaceCache.get(cacheKey);
        }

        const _windows = [];
        const windows = workspace.list_windows();
        for (const window of windows)
            if (window.get_monitor() === monitor && (this.isRelated(window) || allow_unrelated))
                _windows.push(window);

        workspaceCache.set(cacheKey, _windows);
        return _windows;
    }

    // Pass a workspace: null path discards Mutter's real MRU list and falls back to coarser
    // user_time ordering
    getMRUOrder(workspace) {
        const order = new Map();
        global.display.get_tab_list(Meta.TabList.NORMAL, workspace)
            .forEach((w, i) => order.set(w.get_id(), i));
        return order;
    }

    tryTileWithSnappedWindow(window, edgeTiledWindow, previousWorkspace) {
        if (!this._edgeTilingManager) {
            Logger.error('tryTileWithSnappedWindow: edgeTilingManager not set');
            return false;
        }

        const workspace = window.get_workspace();
        const monitor = window.get_monitor();
        const workArea = workspace.get_work_area_for_monitor(monitor);

        const tileState = this._edgeTilingManager.getWindowState(edgeTiledWindow);

        if (!tileState || tileState.zone === TileZone.NONE) {
            Logger.log('Existing window is not edge-tiled, cannot tile');
            return false;
        }

        const occupiedSide = ZONE_SIDE[tileState.zone];
        if (!occupiedSide) {
            Logger.log('Unsupported edge tile zone for dual-tiling');
            return false;
        }

        // The snapped window's open half is used.
        const direction = occupiedSide === 'left' ? 'right' : 'left';

        const existingFrame = edgeTiledWindow.get_frame_rect();
        const existingWidth = existingFrame.width;
        const availableWidth = workArea.width - existingWidth;

        Logger.log(`Auto-tiling: existing window width=${existingWidth}px, available=${availableWidth}px`);

        const targetX = direction === 'left' ? workArea.x : workArea.x + existingWidth;
        const targetY = workArea.y;
        const targetWidth = availableWidth;
        const targetHeight = workArea.height;

        return this._applyDualTile(window, edgeTiledWindow, previousWorkspace, direction, {
            x: targetX, y: targetY, width: targetWidth, height: targetHeight
        });
    }

    _applyDualTile(window, edgeTiledWindow, previousWorkspace, direction, rect) {
        try {
            this._edgeTilingManager.saveWindowState(window);

            window.unmaximize();
            MosaicConstraints.commitRegion(window, rect);

            const zone = SIDE_ZONES[direction].full;
            const state = this._edgeTilingManager.getWindowState(window);
            if (state) {
                state.zone = zone;
                Logger.log(`Dual-tiling: Updated window ${window.get_id()} state to zone ${zone}`);

                this._edgeTilingManager.setupResizeListener(window);
            }

            this._edgeTilingManager.registerAutoTileDependency(window, edgeTiledWindow);

            Logger.log(`Successfully dual-tiled window ${window.get_wm_class()} to ${direction} (${rect.width}x${rect.height})`);
            return true;
        } catch (error) {
            Logger.log(`Failed to tile window: ${error.message}`);
            // Undo the move that positioned it here; stranding is worse than no tiling.
            if (previousWorkspace) {
                moveWindowToWorkspace(window, previousWorkspace, 'dual-tile-undo');
            }
            return false;
        }
    }

    // Always beside the origin, and a sub-workspace of the origin's home.
    createOrReuseAdjacentWorkspace(originWorkspace) {
        const workspaceManager = global.workspace_manager;
        const home = this.subWorkspaces.homeOf(originWorkspace);
        const nextIndex = originWorkspace.index() + 1;
        const nextWorkspace = nextIndex < workspaceManager.get_n_workspaces()
            ? workspaceManager.get_workspace_by_index(nextIndex) : null;

        let targetWorkspace;
        // With a fixed count an empty workspace has a number the user counts on.
        if (Meta.prefs_get_dynamic_workspaces() && nextWorkspace && isWorkspaceEmpty(nextWorkspace)) {
            Logger.log(`[WORKSPACE] Reusing existing empty workspace at WS-${nextIndex}`);
            targetWorkspace = nextWorkspace;
        } else {
            targetWorkspace = this._insertWorkspace(nextIndex);
            this._trackTemporaryWorkspace(targetWorkspace);
        }

        this.subWorkspaces.adopt(home, targetWorkspace);
        return targetWorkspace;
    }

    _insertWorkspace(index) {
        Logger.log(`[WORKSPACE] Creating new workspace and inserting at WS-${index}`);
        const workspaceManager = global.workspace_manager;
        const workspace = workspaceManager.append_new_workspace(false, this.getTimestamp());
        workspaceManager.reorder_workspace(workspace, index);
        // The shell only reserves the panel's space here before the next frame, and windows get
        // their places on it before that.
        Main.layoutManager._updateRegions();
        return workspace;
    }

    // Where a regular window belongs when the given workspace is taken by a maximized one. A lone
    // maximized window sits on a home itself, so a new home slides in under it, and the window
    // stays exactly where it is, now on a sub-workspace.
    homeForRegular(workspace, monitor) {
        const home = this.subWorkspaces.homeOf(workspace);
        if (!this.hasSacredWindow(home, monitor)) return home;

        const newHome = this._insertWorkspace(home.index());
        // Empty until its window lands, which can take a client a moment.
        Main.wm.keepWorkspaceAlive(newHome, constants.EMPTY_HOME_GRACE_MS);
        this.subWorkspaces.adopt(newHome, home);
        for (const other of this.subWorkspaces.subsOf(home)) this.subWorkspaces.adopt(newHome, other);
        this._trackTemporaryWorkspace(home);

        for (const window of this.getMonitorWorkspaceWindows(home, monitor)) {
            if (this.isMaximizedOrFullscreen(window)) this._rememberHome(window, newHome, monitor);
            else if (window.minimized) moveWindowToWorkspace(window, newHome, 'stay-home');
        }
        Logger.log(`[WORKSPACE] WS-${newHome.index()} is the new home of WS-${home.index()}`);
        return newHome;
    }

    // Decided before the window moves, so it goes straight to where it stays.
    placeForRegular(window, workspace, monitor, unused) {
        const home = this.homeForRegular(workspace, monitor);
        if (this._tilingManager.fitsAmong(window, home, monitor)) return home;
        if (unused && this._tilingManager.fitsUnused(window, home, monitor)) return home;
        return this._pickOverflowTarget(window, monitor, false, home);
    }

    // Unmaximizing takes the window back to its home, so it counts as sent away from there.
    _rememberHome(window, home, monitor) {
        const previous = WindowState.get(window, 'maximizedUndoInfo');
        WindowState.set(window, 'maximizedUndoInfo', {
            originalWorkspace: home,
            monitor,
            preMaxSize: previous?.preMaxSize ||
                WindowState.get(window, 'preferredSize') || WindowState.get(window, 'openingSize'),
        });
        WindowState.remove(window, 'openedMaximized');
    }

    // A workspace that emptied while its sub-workspaces are still in use.
    _heirOf(workspace) {
        return this.subWorkspaces.subsOf(workspace).find(ws => !isWorkspaceEmpty(ws)) ?? null;
    }

    // GNOME prunes an emptied dynamic workspace, home or not. With a fixed count the heir has to
    // take over the home's place in the count along with its number.
    _handOverEmptiedHomes() {
        if (Meta.prefs_get_dynamic_workspaces()) return;
        for (const home of this.subWorkspaces.numbered()) {
            const heir = !home.active && isWorkspaceEmpty(home) ? this._heirOf(home) : null;
            if (!heir) continue;
            this._untrackTemporaryWorkspace(heir);
            this._trackTemporaryWorkspace(home);
            this.subWorkspaces.promote(heir);
            this.subWorkspaces.release(home);
        }
    }

    // With a fixed count nothing prunes an emptied workspace, and Mutter writes every added one
    // into the user's num-workspaces setting, so take ours back once it empties.
    _trackTemporaryWorkspace(workspace) {
        if (!Meta.prefs_get_dynamic_workspaces()) this._temporaryWorkspaces.add(workspace);
    }

    _untrackTemporaryWorkspace(workspace) {
        this._temporaryWorkspaces.delete(workspace);
    }

    // Low priority, so a move or a switch in progress lands before anything is judged empty.
    queueEmptiedCheck() {
        if (this._emptiedCheckId || !this._timeoutRegistry) return;
        this._emptiedCheckId = this._timeoutRegistry.addIdle(() => {
            this._emptiedCheckId = 0;
            this.subWorkspaces.releaseEmptied();
            this._handOverEmptiedHomes();
            this._removeEmptyTemporaryWorkspaces();
            this.homecoming?.queue();
            return GLib.SOURCE_REMOVE;
        }, 'windowing_emptiedCheck', GLib.PRIORITY_LOW);
    }

    _removeEmptyTemporaryWorkspaces() {
        const workspaceManager = global.workspace_manager;
        for (const workspace of [...this._temporaryWorkspaces]) {
            const alive = isWorkspaceAlive(workspace);
            if (alive && (workspace.active || !isWorkspaceEmpty(workspace))) continue;

            this._temporaryWorkspaces.delete(workspace);
            // Switching to dynamic workspaces hands the pruning back to the shell.
            if (alive && !Meta.prefs_get_dynamic_workspaces()) {
                Logger.log(`[WORKSPACE] Removing emptied temporary WS-${workspace.index()}`);
                workspaceManager.remove_workspace(workspace, this.getTimestamp());
            }
        }
    }

    // A maximized window needs a sub-workspace to itself; an overflowing one can share.
    _pickOverflowTarget(window, monitor, isSacred, origin = window.get_workspace()) {
        const home = this.subWorkspaces.homeOf(origin);
        const shared = isSacred ? null : [home, ...this.subWorkspaces.subsOf(home)]
            .find(ws => ws !== origin && this._tilingManager?.fitsAmong(window, ws, monitor));
        if (shared) {
            Logger.log(`[PLACEMENT] Window fits on WS-${shared.index()}, in the same group`);
            return shared;
        }
        return this.createOrReuseAdjacentWorkspace(origin);
    }

    // Opened next to another maximized window, it still belongs home, not beside that one.
    _returnWorkspaceFor(window, monitor) {
        const origin = window.get_workspace();
        return this.hasSacredWindow(origin, monitor, window.get_id())
            ? this.subWorkspaces.homeOf(origin) : origin;
    }

    // The window is already growing, so the view goes along at once and the others slide off below.
    _growOnto(window, workspace, monitor, from) {
        this.transitions.resizeAcross(window, { from, hold: true }, () =>
            workspace.activate_with_focus(window, global.get_current_time()));
        this.showWorkspaceSwitcher(workspace, monitor);
    }

    moveOversizedWindow(window, options = { switchFocus: true }) {
        return new Promise(resolve => {
            const workspaceManager = global.workspace_manager;
            const monitor = window.get_monitor();

            if (this._overflowStartCallback) {
                this._overflowStartCallback();
            }

            WindowState.set(window, 'movedByOverflow', true);

            // Set current workspace as origin to prevent overflow target loops.
            const currentIndex = window.get_workspace().index();

            Logger.log(`moveOversizedWindow: origin=${currentIndex}`);

            const isSacred = this.isMaximizedOrFullscreen(window);
            if (!isSacred) this.homecoming?.noteOverflow(window, window.get_workspace());
            const target_workspace = this._pickOverflowTarget(window, monitor, isSacred);

            // A sacred exile always leaves the undo data behind, whether the debounce
            // or the arrival pass initiated it; unmaximize only reads this record.
            if (isSacred && !WindowState.get(window, 'maximizedUndoInfo')) {
                WindowState.set(window, 'maximizedUndoInfo', {
                    originalWorkspace: this._returnWorkspaceFor(window, monitor),
                    monitor,
                    preMaxSize: WindowState.get(window, 'preferredSize') || WindowState.get(window, 'openingSize'),
                });
            }

            const previous_workspace = window.get_workspace();
            const switchFocusRequested = options.switchFocus !== false;

            moveWindowToWorkspace(window, target_workspace, 'overflow');
            if (isSacred && switchFocusRequested && previous_workspace.active)
                this._growOnto(window, target_workspace, monitor, options.growFrom);

            this._timeoutRegistry.addIdle(() => {
                const workspaceIndex = target_workspace.index();
                if (workspaceIndex < 0 || workspaceIndex >= workspaceManager.get_n_workspaces()) {
                    Logger.warn(`Workspace no longer valid: ${workspaceIndex}`);
                    resolve(target_workspace);
                    return GLib.SOURCE_REMOVE;
                }

                // Select focus after any pending workspace switch completes, avoiding conflicts
                // with user-initiated navigation.
                afterWorkspaceSwitch(() => {
                    const stillOnOrigin = global.workspace_manager.get_active_workspace() === previous_workspace;
                    // Restored in the meantime, the window is already back where it came from.
                    const stillThere = isWindowAlive(window) && window.get_workspace() === target_workspace;
                    if (stillOnOrigin && stillThere && switchFocusRequested) {
                        target_workspace.activate(global.get_current_time());
                        this.showWorkspaceSwitcher(target_workspace, monitor);
                    }
                }, this._timeoutRegistry);

                if (this._tilingManager) {
                    Logger.log('moveOversizedWindow: workspace switch done, retiling immediately and then waiting for animations');

                    if (previous_workspace.index() !== target_workspace.index()) {
                        this._tilingManager.tileWorkspaceWindows(previous_workspace, null, monitor);
                    }

                    // Tile target workspace IMMEDIATELY to avert "leap to 0,0"
                    this._tilingManager.tileWorkspaceWindows(target_workspace, null, monitor);

                    afterWorkspaceSwitch(() => {
                        try {
                            this._tilingManager.tileWorkspaceWindows(target_workspace, null, monitor);

                            this._timeoutRegistry.addIdle(() => {
                                try {
                                    if (!isWindowAlive(window) || window.get_workspace() !== target_workspace) {
                                        return;
                                    }
                                    const finalFrame = window.get_frame_rect();
                                    const workArea = target_workspace.get_work_area_for_monitor(monitor);
                                    const expectedX = Math.floor((workArea.width - finalFrame.width) / 2) + workArea.x;
                                    const expectedY = Math.floor((workArea.height - finalFrame.height) / 2) + workArea.y;
                                    const positionError = Math.abs(finalFrame.x - expectedX) + Math.abs(finalFrame.y - expectedY);

                                    if (positionError > 10) {
                                        Logger.log(`moveOversizedWindow: window mispositioned by ${positionError}px, retiling`);
                                        this._tilingManager.tileWorkspaceWindows(target_workspace, null, monitor);
                                    }
                                } finally {
                                    WindowState.remove(window, 'movedByOverflow');

                                    if (this._overflowEndCallback) {
                                        this._overflowEndCallback();
                                    }
                                    resolve(target_workspace);
                                }
                                return GLib.SOURCE_REMOVE;
                            }, 'windowing_positionCheck', GLib.PRIORITY_DEFAULT_IDLE);
                        } catch (e) {
                            Logger.error(`Error during moveOversizedWindow retiling: ${e}`);

                            WindowState.remove(window, 'movedByOverflow');

                            if (this._overflowEndCallback) {
                                this._overflowEndCallback();
                            }
                            resolve(target_workspace);
                        }
                    }, this._timeoutRegistry);
                } else {
                    WindowState.remove(window, 'movedByOverflow');

                    if (this._overflowEndCallback) {
                        this._overflowEndCallback();
                    }
                    resolve(target_workspace);
                }

                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // Exclusion reasons pre-existing before the window has any geometry; early callers (entrance
    // setup) must use this over isExcluded, as an unmapped window reports 0x0 and appears as a 1×1
    // helper.
    isExcludedByPolicy(meta_window) {
        if (!this.isRelated(meta_window) || meta_window.minimized) {
            return true;
        }

        if (meta_window.is_above()) {
            return true;
        }

        const wmClass = meta_window.get_wm_class();
        if (wmClass && BLACKLISTED_WM_CLASSES.includes(wmClass)) {
            return true;
        }

        return false;
    }

    isExcluded(meta_window) {
        if (this.isExcludedByPolicy(meta_window)) {
            return true;
        }

        // 1×1 XWayland utility windows (clipboard helpers) must remain outside the layout;
        // get_frame_rect on a disposed MetaWindow segfaults libmutter, so read it only while the
        // window is living (dead windows keep prior semantics).
        if (isWindowAlive(meta_window)) {
            const frame = meta_window.get_frame_rect();
            if (frame.width <= 1 && frame.height <= 1) {
                return true;
            }
        }

        return false;
    }

    isRelated(meta_window) {
        if (meta_window.is_attached_dialog()) {
            return false;
        }

        if (meta_window.get_transient_for() !== null) {
            return false;
        }

        if (meta_window.window_type !== Meta.WindowType.NORMAL) {
            return false;
        }

        if (meta_window.is_skip_taskbar()) {
            return false;
        }

        if (this.isTrulySticky(meta_window)) {
            return false;
        }

        return true;
    }

    // With workspaces-only-on-primary, Mutter marks secondary monitor windows as on-all-workspaces.
    // That's the monitor policy, not user pinning a window, so it remains a normal mosaic member.
    // The overview layout concurs; both must agree on sticky or they layout different mosaics.
    isTrulySticky(meta_window) {
        if (!meta_window.is_on_all_workspaces()) {
            return false;
        }

        return !isOnFixedDisplay(meta_window, Meta.prefs_get_workspaces_only_on_primary());
    }

    isMaximizedOrFullscreen(window) {
        return window.is_maximized() || window.is_fullscreen() || this._looksNativelyFullscreen(window);
    }

    // Some game engines (Unity's borderless "Fullscreen Window" mode) resize to the monitor's
    // resolution without setting the WM's real maximize/fullscreen state, so nothing flags them
    // sacred and mosaic shrinks then miniaturizes them like any oversized window. Detect the shape
    // instead: no preferred size captured yet, and the frame already spans the whole physical
    // monitor, which normal placement (even maximized) never reaches. openingSize doesn't count,
    // since the sacred path sets it for these very windows.
    _looksNativelyFullscreen(window) {
        if (WindowState.get(window, 'preferredSize'))
            return false;

        const monitor = window.get_monitor();
        if (monitor === null || monitor === undefined || monitor < 0) return false;

        const geom = global.display.get_monitor_geometry(monitor);
        if (!geom) return false;

        const frame = window.get_frame_rect();
        return frame.width >= geom.width && frame.height >= geom.height;
    }

    // Excluded windows (minimized, always on top, a client's hidden helper) claim no mosaic space,
    // so a sacred window need not leave the workspace for them.
    getMosaicOccupants(workspace, monitor) {
        return this.getMonitorWorkspaceWindows(workspace, monitor).filter(w => !this.isExcluded(w));
    }

    hasSacredWindow(workspace, monitor, excludeWindowId = null) {
        if (!workspace || monitor === null || monitor === undefined)
            return false;

        const windows = this.getMonitorWorkspaceWindows(workspace, monitor);
        return windows.some(w =>
            (!excludeWindowId || w.get_id() !== excludeWindowId) &&
            this.isMaximizedOrFullscreen(w)
        );
    }

    renavigate(workspace, condition, lastVisitedIndex = null, monitorIndex = -1) {
        if (!condition) return;

        // Use idle with low priority so GNOME can settle its dynamic workspace states
        this._timeoutRegistry.addIdle(() => {
            const currentIndex = this._indexOfWorkspace(workspace);
            if (currentIndex < 0) return GLib.SOURCE_REMOVE;

            const target = this._ownFamilyTarget(workspace) ??
                this._pickRenavigateTarget(workspace, currentIndex, lastVisitedIndex);

            if (target && target.index() >= 0 && target.index() !== currentIndex) {
                target.activate(this.getTimestamp());
                this.showWorkspaceSwitcher(target, monitorIndex);
            } else {
                Logger.log(`[RENAVIGATE] No suitable target found to navigate away from WS-${currentIndex}`);
            }

            return GLib.SOURCE_REMOVE;
        }, 'windowing_renavigate', GLib.PRIORITY_LOW);
    }

    // Out of a sub-workspace the way leads home, and out of an emptied home to what it left behind.
    _ownFamilyTarget(workspace) {
        if (this.subWorkspaces.isSub(workspace)) return this.subWorkspaces.homeOf(workspace);
        return this._heirOf(workspace);
    }

    // This workspace may already be gone when the caller's idle runs, and workspace.index() throws
    // on a removed one, so compare by identity instead.
    _indexOfWorkspace(workspace) {
        const workspaceManager = global.workspace_manager;
        for (let i = 0; i < workspaceManager.get_n_workspaces(); i++) {
            if (workspaceManager.get_workspace_by_index(i) === workspace) return i;
        }
        return -1;
    }

    _pickRenavigateTarget(workspace, currentIndex, lastVisitedIndex) {
        const lastWorkspaceIndex = global.workspace_manager.get_n_workspaces() - 1;

        let target = this._preferredNeighbor(workspace, currentIndex, lastWorkspaceIndex, lastVisitedIndex);

        if (!target || target.index() === currentIndex) {
            target = workspace.get_neighbor(Meta.MotionDirection.LEFT);

            if (!target || target.index() === currentIndex || target.index() < 0) {
                target = workspace.get_neighbor(Meta.MotionDirection.RIGHT);
            }

            // Last guard: never fall back to the placeholder workspace
            if (target && target.index() === lastWorkspaceIndex) {
                target = null;
            } else if (target) {
                Logger.log(`[RENAVIGATE] Falling back to available neighbor (WS-${target.index()})`);
            }
        }

        return this._guardLeftmostTarget(target, currentIndex);
    }

    // The leftmost workspace has nowhere to return to; going right strands the user in the overflow
    // zone when the target is empty.
    _guardLeftmostTarget(target, currentIndex) {
        if (currentIndex === 0 && target && !this._workspaceHasWindows(target)) {
            Logger.log(`[RENAVIGATE] WS-0 is leftmost and WS-${target.index()} is empty; staying put`);
            return null;
        }
        return target;
    }

    _workspaceHasWindows(workspace) {
        return workspace.list_windows().some(w => !this.isExcluded(w));
    }

    // The last workspace is the placeholder, so from there only left leads out. Elsewhere, go back
    // the way we came; null lets the fallback choose.
    _preferredNeighbor(workspace, currentIndex, lastWorkspaceIndex, lastVisitedIndex) {
        if (currentIndex === lastWorkspaceIndex) {
            const leftNeighbor = workspace.get_neighbor(Meta.MotionDirection.LEFT);
            if (leftNeighbor) {
                Logger.log(`[RENAVIGATE] On final workspace, moving to left neighbor (WS-${leftNeighbor.index()})`);
            }
            return leftNeighbor;
        }

        if (lastVisitedIndex === null || lastVisitedIndex === currentIndex) return null;

        const direction = lastVisitedIndex < currentIndex
            ? Meta.MotionDirection.LEFT
            : Meta.MotionDirection.RIGHT;

        const target = workspace.get_neighbor(direction);

        // Guard: don't jump to the final empty workspace when heading right
        if (target && target.index() === lastWorkspaceIndex) return null;
        if (target) {
            Logger.log(`[RENAVIGATE] Moving ${direction === Meta.MotionDirection.LEFT ? 'left' : 'right'} toward last visited WS-${lastVisitedIndex}`);
        }
        return target;
    }

    showWorkspaceSwitcher(workspace, monitorIndex = -1) {
        if (!workspace) return;

        const index = workspace.index();
        Logger.log(`[SWITCHER] Activating OSD for WS-${index}`);

        if (monitorIndex === -1) {
            monitorIndex = Main.layoutManager.primaryIndex;
        }

        Logger.log(`showWorkspaceSwitcher: showing WorkspaceSwitcherPopup for workspace ${index} on monitor ${monitorIndex}`);

        try {
            if (!Main.wm._workspaceSwitcherPopup) {
                Main.wm._workspaceSwitcherPopup = new WorkspaceSwitcherPopup.WorkspaceSwitcherPopup();
            }

            if (!WindowState.get(Main.wm._workspaceSwitcherPopup, 'destroyConnected')) {
                Main.wm._workspaceSwitcherPopup.connect('destroy', () => {
                    Main.wm._workspaceSwitcherPopup = null;
                });
                WindowState.set(Main.wm._workspaceSwitcherPopup, 'destroyConnected', true);
            }

            Main.wm._workspaceSwitcherPopup.display(index);
        } catch (e) {
            Logger.warn(`WorkspaceSwitcherPopup failed: ${e.message}`);
        }
    }
    destroy() {
        this._temporaryWorkspaces.clear();
        global.workspace_manager.disconnect(this._activeWorkspaceChangedId);
        this._activeWorkspaceChangedId = 0;
        this.subWorkspaces.destroy();
        this._edgeTilingManager = null;
        this._animationsManager = null;
        this._tilingManager = null;
        this._timeoutRegistry = null;
        this._overflowStartCallback = null;
        this._overflowEndCallback = null;
        this._windowsCache = new WeakMap();
    }
});
