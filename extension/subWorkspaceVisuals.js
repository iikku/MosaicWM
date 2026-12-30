// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Draws a home and its sub-workspaces as one unit in the overview, the panel and the switcher.

import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspaceSwitcherPopup from 'resource:///org/gnome/shell/ui/workspaceSwitcherPopup.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';

import { WorkspaceIndicatorGroups } from './workspaceIndicator.js';

// A sub-workspace is drawn smaller than its home and close to it, both on a shared tray.
const SUB_THUMBNAIL_SCALE = 0.78;
const INNER_GAP = 4;
const TRAY_PADDING = 5;

// Mirrors WORKSPACE_CUT_SIZE in the shell's workspaceThumbnail.js: how far into a thumbnail
// the drop target for the gap beside it reaches.
const GAP_REACH = 10;

// Mirrors INACTIVE_WORKSPACE_DOT_SCALE in the shell's panel.js.
const INACTIVE_DOT_SCALE = 0.75;
const SUB_DOT_SCALE = 0.6;
const SUB_DOT_PULL = 3;

const lerp = (from, to, progress) => from + (to - from) * progress;

export class SubWorkspaceVisuals {
    constructor(subWorkspaces, injectionManager) {
        this._subWorkspaces = subWorkspaces;
        this._trays = new Map();

        this._patchThumbnails(injectionManager);
        this._patchPanelDots(injectionManager);
        this._patchSwitcher(injectionManager);

        this._indicatorGroups = new WorkspaceIndicatorGroups(subWorkspaces);
        subWorkspaces.onChanged = () => this._sync();
        this._sync();
    }

    get _thumbnailsBox() {
        return Main.overview._overview?.controls?._thumbnailsBox ?? null;
    }

    get _panelDots() {
        return Main.panel.statusArea.activities?.get_first_child() ?? null;
    }

    _sync() {
        this._thumbnailsBox?.queue_relayout();
        this._panelDots?._updateExpansion?.();
        this._indicatorGroups.queueSync();
    }

    // --- Overview thumbnails

    _patchThumbnails(injectionManager) {
        const visuals = this;
        const proto = WorkspaceThumbnail.ThumbnailsBox.prototype;

        injectionManager.overrideMethod(proto, 'addThumbnails', originalMethod => {
            return function (...args) {
                originalMethod.apply(this, args);
                visuals._ensureTrays(this);
            };
        });
        injectionManager.overrideMethod(proto, 'vfunc_allocate', originalMethod => {
            return function (box) {
                originalMethod.call(this, box);
                visuals._groupThumbnails(this);
            };
        });
        injectionManager.overrideMethod(proto, '_getPlaceholderTarget', originalMethod => {
            return function (index, spacing, rtl) {
                return visuals._gapBefore(this, index, rtl) ?? originalMethod.call(this, index, spacing, rtl);
            };
        });
        injectionManager.overrideMethod(proto, '_withinWorkspace', originalMethod => {
            return function (x, index, rtl) {
                const reach = visuals._thumbnailReach(this, index, rtl);
                return reach ? x > reach[0] && x <= reach[1] : originalMethod.call(this, x, index, rtl);
            };
        });
    }

    // Actors can't be added while the box is allocating, so there is one ready for every group
    // the thumbnails could form.
    _ensureTrays(thumbnailsBox) {
        const trays = this._trays.get(thumbnailsBox) ?? [];
        if (!this._trays.has(thumbnailsBox)) {
            this._trays.set(thumbnailsBox, trays);
            thumbnailsBox.connectObject('destroy', () => this._trays.delete(thumbnailsBox), this);
        }
        while (trays.length < Math.ceil(thumbnailsBox._thumbnails.length / 2)) {
            const tray = new St.Widget({ style_class: 'mosaicwm-workspace-group', opacity: 0 });
            thumbnailsBox.insert_child_below(tray, null);
            trays.push(tray);
        }
    }

    _isSub(thumbnail) {
        return thumbnail !== undefined && this._subWorkspaces.isSub(thumbnail.metaWorkspace);
    }

    // The shell has just laid the thumbnails out evenly. This pulls each group together and
    // hands the space that frees to the gaps around it.
    _groupThumbnails(thumbnailsBox) {
        const thumbnails = thumbnailsBox._thumbnails;
        // Not get_allocation_box(): with a relayout pending it would start another one inside this one.
        const slots = thumbnails.map(thumbnail => thumbnail.allocation.copy());
        if (thumbnails.some(t => this._isSub(t))) {
            this._closeRanks(thumbnailsBox, thumbnails, slots);
            this._reallocate(thumbnailsBox, thumbnails, slots);
        }
        this._placeTrays(thumbnailsBox, thumbnails, slots);
    }

    _closeRanks(thumbnailsBox, thumbnails, slots) {
        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        const direction = rtl ? -1 : 1;
        const spacing = thumbnailsBox.get_theme_node().get_length('spacing');
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        let shift = 0;
        this._placeholderShift = 0;

        slots.forEach((slot, i) => {
            const shown = 1 - thumbnails[i].collapse_fraction;
            const isSub = this._isSub(thumbnails[i]);
            if (isSub) shift -= (spacing - INNER_GAP * scale) * shown;
            else if (this._isSub(thumbnails[i - 1]) || this._isSub(thumbnails[i + 1])) shift += TRAY_PADDING * scale * shown;

            if (i === thumbnailsBox._dropPlaceholderPos) this._placeholderShift = shift;
            const width = slot.get_width();
            const height = slot.get_height();
            const trimmed = isSub ? width * (1 - SUB_THUMBNAIL_SCALE) : 0;
            const start = (rtl ? slot.x2 : slot.x1) + shift * direction;
            slot.x1 = Math.round(rtl ? start - (width - trimmed) : start);
            slot.x2 = slot.x1 + Math.round(width - trimmed);
            if (isSub) {
                slot.y1 = Math.round(slot.y1 + height * (1 - SUB_THUMBNAIL_SCALE) / 2);
                slot.y2 = slot.y1 + Math.round(height * SUB_THUMBNAIL_SCALE);
            }
            shift -= trimmed * shown;
        });

        const recenter = -Math.round(shift / 2) * direction;
        for (const slot of slots) {
            slot.x1 += recenter;
            slot.x2 += recenter;
        }
        this._placeholderShift = Math.round(this._placeholderShift * direction + recenter);
    }

    _reallocate(thumbnailsBox, thumbnails, slots) {
        const { width, height } = thumbnailsBox._porthole;
        thumbnails.forEach((thumbnail, i) => {
            thumbnail.setScale(slots[i].get_width() / width, slots[i].get_height() / height);
            thumbnail.allocate(slots[i]);
        });

        if (thumbnailsBox._dropPlaceholderPos !== -1) {
            const box = thumbnailsBox._dropPlaceholder.allocation.copy();
            box.x1 += this._placeholderShift;
            box.x2 += this._placeholderShift;
            thumbnailsBox._dropPlaceholder.allocate(box);
        }

        this._allocateIndicator(thumbnailsBox, slots);
    }

    _allocateIndicator(thumbnailsBox, slots) {
        const position = thumbnailsBox._scrollAdjustment.value;
        const from = slots[Math.floor(position)];
        const to = slots[Math.ceil(position)];
        if (!from || !to) return;

        const node = thumbnailsBox._indicator.get_theme_node();
        const border = side => node.get_padding(side) + node.get_border_width(side);
        const progress = position % 1;
        thumbnailsBox._indicator.allocate(new Clutter.ActorBox({
            x1: lerp(from.x1, to.x1, progress) - border(St.Side.LEFT),
            x2: lerp(from.x2, to.x2, progress) + border(St.Side.RIGHT),
            y1: lerp(from.y1, to.y1, progress) - border(St.Side.TOP),
            y2: lerp(from.y2, to.y2, progress) + border(St.Side.BOTTOM),
        }));
    }

    _placeTrays(thumbnailsBox, thumbnails, slots) {
        const groups = [];
        thumbnails.forEach((thumbnail, i) => {
            if (!this._isSub(thumbnail)) groups.push([]);
            groups.at(-1)?.push(i);
        });
        const shared = groups.filter(indices => indices.length > 1);
        const padding = TRAY_PADDING * St.ThemeContext.get_for_stage(global.stage).scale_factor;

        (this._trays.get(thumbnailsBox) ?? []).forEach((tray, i) => {
            const members = shared[i]?.map(index => slots[index]);
            tray.opacity = members ? 255 : 0;
            tray.allocate(new Clutter.ActorBox(members ? {
                x1: Math.min(...members.map(slot => slot.x1)) - padding,
                x2: Math.max(...members.map(slot => slot.x2)) + padding,
                y1: Math.min(...members.map(slot => slot.y1)) - padding,
                y2: Math.max(...members.map(slot => slot.y2)) + padding,
            } : {}));
        });
    }

    // Nothing can be dropped between a home and its sub-workspaces, so no gap opens there.
    _gapBefore(thumbnailsBox, index, rtl) {
        const thumbnail = thumbnailsBox._thumbnails[index];
        const previous = thumbnailsBox._thumbnails[index - 1];
        if (rtl || !previous) return null;
        if (this._isSub(thumbnail)) return [0, 0];
        if (!this._isSub(previous)) return null;
        return [previous.x + previous.width - GAP_REACH, thumbnail.x + GAP_REACH];
    }

    _thumbnailReach(thumbnailsBox, index, rtl) {
        const thumbnails = thumbnailsBox._thumbnails;
        const thumbnail = thumbnails[index];
        const isSub = this._isSub(thumbnail);
        const leadsSub = this._isSub(thumbnails[index + 1]);
        if (rtl || !(isSub || leadsSub)) return null;

        const end = thumbnail.x + thumbnail.width;
        return [
            isSub ? thumbnails[index - 1].x + thumbnails[index - 1].width : thumbnail.x + GAP_REACH,
            leadsSub || index === thumbnails.length - 1 ? end : end - GAP_REACH,
        ];
    }

    // --- Panel dots and the switcher popup

    _patchPanelDots(injectionManager) {
        const dots = this._panelDots;
        if (!dots?._updateExpansion) return;

        const visuals = this;
        injectionManager.overrideMethod(Object.getPrototypeOf(dots), '_updateExpansion', originalMethod => {
            return function (...args) {
                originalMethod.apply(this, args);
                visuals._shapeDots(this.get_children());
            };
        });
    }

    _shapeDots(dots) {
        let pull = 0;
        dots.forEach((dot, i) => {
            const workspace = global.workspace_manager.get_workspace_by_index(i);
            const isSub = workspace !== null && this._subWorkspaces.isSub(workspace);
            pull = isSub ? pull + SUB_DOT_PULL : 0;
            const scale = lerp(INACTIVE_DOT_SCALE, 1, dot.expansion) * (isSub ? SUB_DOT_SCALE : 1);
            dot._dot?.set({ scale_x: scale, scale_y: scale, translation_x: -pull });
        });
    }

    _patchSwitcher(injectionManager) {
        const visuals = this;
        const proto = WorkspaceSwitcherPopup.MonitorWorkspaceSwitcherPopup.prototype;
        injectionManager.overrideMethod(proto, 'redisplay', originalMethod => {
            return function (...args) {
                originalMethod.apply(this, args);
                const manager = global.workspace_manager;
                const isSub = this._list.get_children().map((_, i) =>
                    visuals._subWorkspaces.isSub(manager.get_workspace_by_index(i)));
                this._list.get_children().forEach((dot, i) => {
                    if (isSub[i]) dot.add_style_class_name('mosaicwm-sub-workspace');
                    if (isSub[i + 1]) dot.add_style_class_name('mosaicwm-before-sub-workspace');
                });
            };
        });
    }

    // The injections are undone by their manager, before this is called.
    destroy() {
        this._subWorkspaces.onChanged = null;
        this._indicatorGroups.destroy();
        for (const [thumbnailsBox, trays] of this._trays) {
            thumbnailsBox.disconnectObject(this);
            for (const tray of trays) tray.destroy();
        }
        this._trays.clear();
        for (const dot of this._panelDots?.get_children() ?? []) {
            const scale = lerp(INACTIVE_DOT_SCALE, 1, dot.expansion);
            dot._dot?.set({ scale_x: scale, scale_y: scale, translation_x: 0 });
        }
        this._thumbnailsBox?.queue_relayout();
    }
}
