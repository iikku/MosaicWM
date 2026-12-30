// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Shows sub-workspaces as part of their home in GNOME's own Workspace Indicator extension.

import Meta from 'gi://Meta';
import St from 'gi://St';
import { InjectionManager } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import * as Logger from './logger.js';

const ROLE = 'workspace-indicator';

function workspaceAt(index) {
    return global.workspace_manager.get_workspace_by_index(index);
}

function has(object, ...names) {
    return names.every(name => Boolean(object?.[name]));
}

// The indicator draws one box per GNOME workspace and knows nothing of homes. It is another
// extension, free to come, go and change, so all that is patched is the instance in the panel,
// and only when it is built the way this expects.
export class WorkspaceIndicatorGroups {
    constructor(subWorkspaces) {
        this._subWorkspaces = subWorkspaces;
        this._indicator = null;
        this._injections = null;
        this._drawn = [];
        this._laterId = 0;

        Main.extensionManager.connectObject('extension-state-changed', () => this._attach(), this);
        global.workspace_manager.connectObject('workspaces-reordered', () => this.queueSync(), this);
        this._attach();
    }

    // Groups change several times in a row, and at moments when actors had better stay put.
    queueSync() {
        if (!this._indicator || this._laterId) return;
        this._laterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            this._sync();
            return false;
        });
    }

    _attach() {
        const indicator = Main.panel.statusArea[ROLE] ?? null;
        if (indicator === this._indicator) return;
        this._detach();
        if (!this._isKnown(indicator)) return;

        this._indicator = indicator;
        indicator.connectObject('destroy', () => this._detach(), this);
        this._injections = new InjectionManager();
        this._patchPreviews(indicator._thumbnails);
        this._patchMenu(indicator.menu);
        this._redraw();
    }

    _isKnown(indicator) {
        if (!indicator) return false;
        const { _thumbnails: previews, menu } = indicator;
        const thumbnail = previews?._thumbnailsBox?.get_first_child();
        const known = has(previews, '_updateThumbnails', '_updateScrollPosition') &&
            has(thumbnail, '_syncTooltip', '_moveWindow') &&
            has(menu, '_workspacesSection', '_updateWorkspaceItems', '_updateActiveIndicator');
        if (!known) Logger.log('Workspace indicator is not one we know; left alone');
        return known;
    }

    _detach() {
        if (this._laterId) global.compositor.get_laters().remove(this._laterId);
        this._laterId = 0;
        this._injections?.clear();
        this._injections = null;
        if (this._indicator) {
            delete this._indicator.menu.activeName;
            this._indicator.disconnectObject(this);
        }
        this._indicator = null;
        this._drawn = [];
    }

    _redraw() {
        this._indicator._thumbnails._updateThumbnails();
        this._indicator.menu._updateWorkspaceItems();
    }

    _layout() {
        return Array.from({ length: global.workspace_manager.n_workspaces }, (_, i) => {
            const workspace = workspaceAt(i);
            return { workspace, home: this._subWorkspaces.homeOf(workspace) };
        });
    }

    _sync() {
        const layout = this._layout();
        const same = layout.length === this._drawn.length && layout.every(({ workspace, home }, i) =>
            workspace === this._drawn[i].workspace && home === this._drawn[i].home);
        if (!same) this._redraw();
    }

    // Names go by position in GNOME; here they follow the number the workspace answers to.
    _nameIndex(workspace) {
        return this._subWorkspaces.numbered().indexOf(this._subWorkspaces.homeOf(workspace));
    }

    // --- Previews in the panel

    _patchPreviews(previews) {
        const groups = this;
        this._injections.overrideMethod(previews, '_updateThumbnails', originalMethod => {
            return function () {
                originalMethod.call(this);
                groups._groupThumbnails(this);
            };
        });

        const proto = Object.getPrototypeOf(previews._thumbnailsBox.get_first_child());
        this._injections.overrideMethod(proto, '_syncTooltip', originalMethod => {
            return function () {
                const index = this._index;
                this._index = groups._nameIndex(this._workspace);
                originalMethod.call(this);
                this._index = index;
            };
        });
        // A sub-workspace is taken by the window that needed it, so a drop there means its home.
        this._injections.overrideMethod(proto, '_moveWindow', originalMethod => {
            return function (window) {
                const index = this._index;
                this._index = groups._subWorkspaces.homeOf(this._workspace).index();
                originalMethod.call(this, window);
                this._index = index;
            };
        });
    }

    _groupThumbnails(previews) {
        const box = previews._thumbnailsBox;
        this._drawn = this._layout();

        const members = new Map();
        box.get_children().forEach((thumbnail, i) => {
            const { workspace, home } = this._drawn[i];
            if (workspace !== home) thumbnail.add_style_class_name('mosaicwm-sub-workspace');
            members.set(home, [...members.get(home) ?? [], thumbnail]);
        });

        const shared = [...members.values()].filter(thumbnails => thumbnails.length > 1);
        for (const thumbnails of shared) this._wrap(box, thumbnails);
        if (shared.length > 0 && previews.mapped) previews._updateScrollPosition();
    }

    _wrap(box, thumbnails) {
        const tray = new St.BoxLayout({ style_class: 'mosaicwm-indicator-group', y_expand: true });
        // The indicator scrolls to whichever child says it is active.
        Object.defineProperty(tray, 'active', { get: () => thumbnails.some(t => t.active) });
        box.insert_child_below(tray, thumbnails[0]);
        for (const thumbnail of thumbnails) {
            box.remove_child(thumbnail);
            tray.add_child(thumbnail);
        }
    }

    // --- Menu

    // One row per home. The rows of the others stay, hidden, since the menu saves the names by
    // reading every row.
    _patchMenu(menu) {
        const groups = this;
        const rows = () => menu._workspacesSection.box.get_children();

        Object.defineProperty(menu, 'activeName', {
            configurable: true,
            get: () => Meta.prefs_get_workspace_name(this._nameIndex(global.workspace_manager.get_active_workspace())),
        });
        this._injections.overrideMethod(menu, '_updateActiveIndicator', () => {
            return function () {
                const active = groups._nameIndex(global.workspace_manager.get_active_workspace());
                rows().forEach((row, i) =>
                    row.setOrnament(i === active ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE));
                this.emit('active-name-changed');
            };
        });
        this._injections.overrideMethod(menu, '_updateWorkspaceItems', originalMethod => {
            return function () {
                originalMethod.call(this);
                const homes = groups._subWorkspaces.numbered().length;
                rows().forEach((row, i) => {
                    row.visible = i < homes;
                    row.activate = event => groups._activateHome(menu, i, event);
                });
            };
        });
    }

    _activateHome(menu, position, event) {
        menu.itemActivated();
        this._subWorkspaces.numbered()[position]?.activate(event?.get_time() ?? global.get_current_time());
    }

    destroy() {
        Main.extensionManager.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        const indicator = this._indicator;
        this._detach();
        if (!indicator) return;

        for (const row of indicator.menu._workspacesSection.box.get_children()) {
            delete row.activate;
            row.visible = true;
        }
        indicator._thumbnails._updateThumbnails();
        indicator.menu._updateWorkspaceItems();
    }
}
