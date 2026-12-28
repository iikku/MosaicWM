// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Lets the overview open while a window is being moved, and drops the window on a workspace there.

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Logger from './logger.js';
import * as constants from './constants.js';
import { isMoveGrabOp } from './grabOps.js';
import { isWindowAlive } from './liveness.js';

const DROP_TARGET_CLASS = 'mosaicwm-drop-target';

const POINTER_EVENTS = [Clutter.EventType.MOTION, Clutter.EventType.TOUCH_UPDATE];
const SUPER_MASKS = Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK;

// Mutter handles no keybindings during a window move, and the shell refuses to open the overview
// over one. File drags are the exception: the overview then opens without taking the input grab.
// Borrowing that mode leaves Mutter's own move running underneath, so releasing the button still
// ends it as usual and only the place under the pointer needs working out here.
export class OverviewDrag {
    constructor(extension) {
        this._ext = extension;
        this._window = null;
        this._filterId = 0;
        this._overviewIds = [];
        this._superPressed = false;
        this._cancelled = false;
        this._inOverview = false;
        this._clone = null;
        this._hiddenPreview = null;
        this._target = null;
    }

    get inOverview() {
        return this._inOverview;
    }

    get _controls() {
        return Main.overview._overview?.controls ?? Main.overview._overview?._controls ?? null;
    }

    get _thumbnailsBox() {
        return this._controls?._thumbnailsBox ?? null;
    }

    begin(window, grabOp) {
        this.end();
        if (!isMoveGrabOp(grabOp) || grabOp === Meta.GrabOp.KEYBOARD_MOVING) return;
        if (Main.overview.isDummy || Main.overview.visible) return;

        this._window = window;
        this._superPressed = false;
        this._cancelled = false;
        Main.overview._inXdndDrag = true;
        this._forceThumbnails();

        this._filterId = Clutter.Event.add_filter(global.stage, event => this._onEvent(event));
        this._overviewIds = [
            Main.overview.connect('showing', () => this._enterOverview()),
            Main.overview.connect('hidden', () => this._leaveOverview()),
        ];
    }

    // Where the window was let go: a workspace, or null when it should go back where it was.
    takeDropWorkspace() {
        if (!this._inOverview || this._cancelled || !isWindowAlive(this._window)) return null;

        this._updateTarget();
        const target = this._target;
        if (!target) return null;
        if (target.insertAt === undefined) return target.workspace;

        const { subWorkspaces } = this._ext.windowingManager;
        const manager = global.workspace_manager;
        const workspace = manager.append_new_workspace(false, global.get_current_time());
        manager.reorder_workspace(workspace, subWorkspaces.insertionIndex(target.insertAt));
        return workspace;
    }

    end() {
        if (!this._window) return;

        if (this._filterId) Clutter.Event.remove_filter(this._filterId);
        this._filterId = 0;
        for (const id of this._overviewIds) Main.overview.disconnect(id);
        this._overviewIds = [];

        this._setTarget(null);
        this._dropVisuals();
        Main.overview._inXdndDrag = false;
        if (this._inOverview) Main.overview.hide();
        this._inOverview = false;
        this._releaseThumbnails();
        this._window = null;
    }

    destroy() {
        this.end();
        this._ext = null;
    }

    _onEvent(event) {
        const type = event.type();
        if (POINTER_EVENTS.includes(type)) {
            if (this._inOverview) this._onPointerMoved(...event.get_coords());
        } else if (type === Clutter.EventType.KEY_PRESS) {
            return this._onKeyPress(event);
        } else if (type === Clutter.EventType.KEY_RELEASE) {
            return this._onKeyRelease(event);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _isOverviewKey(event) {
        // Mutter reports the action by keycode, whatever key the user picked for the overview.
        const action = global.display.get_keybinding_action(event.get_key_code(), 0);
        return action === Meta.KeyBindingAction.OVERLAY_KEY;
    }

    _onKeyPress(event) {
        if (this._isOverviewKey(event)) {
            this._superPressed = true;
            return Clutter.EVENT_PROPAGATE;
        }

        this._superPressed = false;
        if (event.get_key_symbol() === Clutter.KEY_Escape) {
            // Mutter ends the move itself on Escape; only the reason has to be remembered.
            this._cancelled = true;
            return Clutter.EVENT_PROPAGATE;
        }

        const workspace = this._workspaceForKey(event);
        if (!workspace) return Clutter.EVENT_PROPAGATE;
        this._carryTo(workspace);
        return Clutter.EVENT_STOP;
    }

    // The press has to happen during the move too: Super is also what starts one from anywhere
    // on the window, and letting go of that must not open the overview.
    _onKeyRelease(event) {
        if (!this._superPressed || !this._isOverviewKey(event)) return Clutter.EVENT_PROPAGATE;

        this._superPressed = false;
        if (!Main.overview.animationInProgress) Main.overview.toggle();
        return Clutter.EVENT_PROPAGATE;
    }

    _workspaceForKey(event) {
        const manager = global.workspace_manager;
        const state = event.get_state();
        const action = global.display.get_keybinding_action(event.get_key_code(), state);
        const { KeyBindingAction, MotionDirection } = Meta;

        for (const [first, left, right] of [
            [KeyBindingAction.WORKSPACE_1, KeyBindingAction.WORKSPACE_LEFT, KeyBindingAction.WORKSPACE_RIGHT],
            [KeyBindingAction.MOVE_TO_WORKSPACE_1, KeyBindingAction.MOVE_TO_WORKSPACE_LEFT, KeyBindingAction.MOVE_TO_WORKSPACE_RIGHT],
        ]) {
            if (action >= first && action < first + 12)
                return this._workspaceAt(action - first);
            if (action === left) return manager.get_active_workspace().get_neighbor(MotionDirection.LEFT);
            if (action === right) return manager.get_active_workspace().get_neighbor(MotionDirection.RIGHT);
        }

        // Super+number launches dash apps by default, which is no use with a window in hand.
        const digit = event.get_key_symbol() - Clutter.KEY_1;
        return (state & SUPER_MASKS) && digit >= 0 && digit < 9 ? this._workspaceAt(digit) : null;
    }

    _workspaceAt(index) {
        return this._ext.windowingManager.subWorkspaces.targetForNumber(index + 1, false);
    }

    // Mutter brings a window being moved along when the workspace changes.
    _carryTo(workspace) {
        if (workspace === global.workspace_manager.get_active_workspace()) return;
        Logger.log(`[OVERVIEW-DRAG] Carrying ${this._window.get_id()} to WS-${workspace.index()}`);
        this._ext.dragHandler.suspendDrag();
        workspace.activate(global.get_current_time());
        this._ext.windowingManager.showWorkspaceSwitcher(workspace);
        if (!this._inOverview) this._ext.dragHandler.resumeDrag();
    }

    _enterOverview() {
        Logger.log(`[OVERVIEW-DRAG] Overview opened while moving ${this._window.get_id()}`);
        this._inOverview = true;
        this._ext.dragHandler.suspendDrag();
        this._createClone();
    }

    // Closing the overview with the button still down goes back to an ordinary move.
    _leaveOverview() {
        if (!this._inOverview) return;
        this._inOverview = false;
        this._setTarget(null);
        this._dropVisuals();
        this._ext.dragHandler.resumeDrag();
    }

    _createClone() {
        const actor = this._window.get_compositor_private();
        if (!actor) return;

        const frame = this._window.get_frame_rect();
        const buffer = this._window.get_buffer_rect();
        const [x, y] = global.get_pointer();
        this._cloneScale = 1;
        this._frameSize = Math.max(frame.width, frame.height);

        this._clone = new Clutter.Clone({ source: actor, width: buffer.width, height: buffer.height });
        // Pivoting on the held point keeps the pointer on the same spot of the window at any scale.
        this._holdX = Math.min(Math.max(x - buffer.x, 0), buffer.width);
        this._holdY = Math.min(Math.max(y - buffer.y, 0), buffer.height);
        this._clone.set_pivot_point(this._holdX / buffer.width, this._holdY / buffer.height);
        Main.uiGroup.add_child(this._clone);
        this._moveClone(x, y);
        this._shrinkClone(constants.OVERVIEW_DRAG_MAX_SIZE);
        this._hidePreview();
    }

    _shrinkClone(size) {
        const scale = Math.min(1, size / this._frameSize);
        if (!this._clone || scale === this._cloneScale) return;
        this._cloneScale = scale;
        this._clone.ease({
            scale_x: scale,
            scale_y: scale,
            opacity: constants.OVERVIEW_DRAG_OPACITY,
            duration: constants.ANIMATION_DURATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _moveClone(x, y) {
        this._clone?.set_position(Math.round(x - this._holdX), Math.round(y - this._holdY));
    }

    // The window hangs from the pointer, so its picture in the window picker would be a double.
    _hidePreview() {
        for (const view of this._workspaceViews()) {
            for (const preview of view._windows ?? []) {
                if (preview.metaWindow !== this._window) continue;
                preview.hide();
                this._hiddenPreview = preview;
                preview.connectObject('destroy', () => (this._hiddenPreview = null), this);
                return;
            }
        }
    }

    _dropVisuals() {
        this._clone?.destroy();
        this._clone = null;
        this._hiddenPreview?.disconnectObject(this);
        this._hiddenPreview?.show();
        this._hiddenPreview = null;
    }

    _workspaceViews() {
        const views = this._controls?._workspacesDisplay?._workspacesViews ?? [];
        return views.flatMap(view => view._workspaces ?? []);
    }

    _onPointerMoved(x, y) {
        this._moveClone(x, y);
        this._updateTarget(x, y);
    }

    _updateTarget(x = null, y = null) {
        if (x === null) [x, y] = global.get_pointer();
        this._setTarget(this._thumbnailTarget(x, y) ?? this._viewTarget(x, y));
    }

    // The thumbnails already work out which workspace or gap a point belongs to, and open the gap.
    _thumbnailTarget(x, y) {
        const box = this._thumbnailsBox;
        if (!box?.visible) return null;

        const [ok, localX, localY] = box.transform_stage_point(x, y);
        if (!ok || localX < 0 || localX > box.width || localY < 0 || localY > box.height) {
            box._onLeave();
            this._shrinkClone(constants.OVERVIEW_DRAG_MAX_SIZE);
            return null;
        }

        // Any bigger and it would cover the very workspaces being aimed at.
        this._shrinkClone(box.height);

        box.handleDragOver({ metaWindow: this._window }, this._clone, localX, localY, 0);
        if (box._dropPlaceholderPos !== -1) return { insertAt: box._dropPlaceholderPos };

        const thumbnail = box._thumbnails[box._dropWorkspace];
        return this._targetFor(thumbnail?.metaWorkspace, thumbnail);
    }

    _viewTarget(x, y) {
        const view = this._workspaceViews().find(v => {
            const [ok, localX, localY] = v.transform_stage_point(x, y);
            return ok && localX >= 0 && localX <= v.width && localY >= 0 && localY <= v.height;
        });
        return this._targetFor(view?.metaWorkspace, null);
    }

    _targetFor(workspace, actor) {
        if (!workspace) return null;
        // A sub-workspace is taken by the window that needed it, so a drop there means its home.
        const home = this._ext.windowingManager.subWorkspaces.homeOf(workspace);
        return home === this._window.get_workspace() ? null : { workspace: home, actor };
    }

    _setTarget(target) {
        if (this._target?.actor !== target?.actor) {
            this._target?.actor?.remove_style_class_name(DROP_TARGET_CLASS);
            target?.actor?.add_style_class_name(DROP_TARGET_CLASS);
        }
        this._target = target;
    }

    // The shell hides the strip while there is only one workspace in use, which is exactly when
    // a window has nowhere else to be dropped.
    _forceThumbnails() {
        const box = this._thumbnailsBox;
        if (!box) return;
        box._updateShouldShow = () => {
            if (box._shouldShow) return;
            box._shouldShow = true;
            box.notify('should-show');
        };
        box._updateShouldShow();
    }

    _releaseThumbnails() {
        const box = this._thumbnailsBox;
        if (!box || !Object.hasOwn(box, '_updateShouldShow')) return;
        delete box._updateShouldShow;
        // While the overview animates out, a strip vanishing at once would be a visible jump.
        if (!Main.overview.visible) box._updateShouldShow();
        else {
            const id = Main.overview.connect('hidden', () => {
                Main.overview.disconnect(id);
                box._updateShouldShow();
            });
        }
    }
}
