// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Draws each window in the overview's workspace thumbnails where the mosaic has it.

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';

import { MosaicModel } from './mosaicModel.js';

// The shell copies a window at its frame. A miniature is a full-size frame drawn small somewhere
// else, and frames don't move while the overview is open, so both would show in the wrong place.
export class OverviewThumbnails {
    constructor(ext, injectionManager) {
        this._ext = ext;
        const thumbnails = this;
        const proto = WorkspaceThumbnail.WindowClone.prototype;

        injectionManager.overrideMethod(proto, '_init', originalMethod => {
            return function (...args) {
                originalMethod.apply(this, args);
                // The frame can reach the size its place asks for after the position settles.
                this.realWindow.connectObject('notify::size', () => thumbnails._place(this), this);
                this.connect('drag-end', () => thumbnails._place(this));
            };
        });
        injectionManager.overrideMethod(proto, '_onPositionChanged', originalMethod => {
            return function (...args) {
                if (!thumbnails._place(this)) originalMethod.apply(this, args);
            };
        });
    }

    // The layout changed without any window moving, so no signal tells the thumbnails.
    sync(workspace) {
        const thumbnails = Main.overview._overview?.controls?._thumbnailsBox?._thumbnails ?? [];
        for (const thumbnail of thumbnails) {
            if (thumbnail.metaWorkspace === workspace)
                thumbnail._windows.forEach(clone => clone._onPositionChanged());
        }
    }

    _place(clone) {
        // A dragged copy follows the pointer; it is put back in its place afterwards.
        if (clone.inDrag) return true;

        const window = clone.metaWindow;
        const frame = window.get_frame_rect();
        const region = this._regionOf(window);
        if (!region || frame.width <= 0 || frame.height <= 0) {
            clone.set_scale(1, 1);
            return false;
        }

        const buffer = window.get_buffer_rect();
        const scaleX = region.width / frame.width;
        const scaleY = region.height / frame.height;
        clone.set_scale(scaleX, scaleY);
        clone.set_position(region.x - (frame.x - buffer.x) * scaleX, region.y - (frame.y - buffer.y) * scaleY);
        return true;
    }

    // Only a window the mosaic places has a region that counts; the rest are where their frame is.
    _regionOf(window) {
        const { windowingManager, edgeTilingManager } = this._ext;
        const workspace = window.get_workspace();
        if (!workspace || windowingManager.isExcluded(window) || windowingManager.isMaximizedOrFullscreen(window) ||
            edgeTilingManager.isEdgeTiled(window) || !this._ext.isMosaicEnabledForWorkspace(workspace)) return null;
        return MosaicModel.store.groupFor(workspace.index(), window.get_monitor())?.regionOf(window.get_id()) ?? null;
    }
}
