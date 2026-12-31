'use strict';
Object.assign(BKHighlight, {
        // ─── 数据 CRUD ────────────────────────────────────────────
        _touchHighlight: function (h) {
            h.updatedAt = window.BK && window.BK.SyncData ? window.BK.SyncData.nextChangeTime(h) : Date.now();
        },

        addHighlight: function (color, underline) {
            var range = this._pendingRange;
            if (!range) return null;
            var rangeNode = range.commonAncestorContainer;
            var container = (rangeNode.nodeType === 3 ? rangeNode.parentElement : rangeNode).closest('.content, .bible-reading');
            if (!container) return null;
            var position = this.getSelectionPosition(container, range);
            if (!position) return null;

            var textNodes = this.getTextNodes(container);
            var pageText = '';
            for (var ti = 0; ti < textNodes.length; ti++) pageText += textNodes[ti].textContent;
            var ctx = this._extractContext(pageText, position.start, position.end);

            var highlight = {
                id:        Date.now().toString(),
                start:     position.start,
                end:       position.end,
                text:      range.toString(),
                prefix:    ctx.prefix,
                suffix:    ctx.suffix,
                color:     (color === null || color === 'note' || color === undefined) ? null : (color || this.config.defaultColor),
                underline: !!underline,
                note:      '',
                timestamp: Date.now()
            };

            this.highlights.push(highlight);
            var self = this;
            var pageKey = this.getPageKey();
            this._pendingRange = null;
            this._suppressSelMenuUntil = Date.now() + 800;
            ++this._restoreGen;
            var selection = window.getSelection();
            if (selection) selection.removeAllRanges();
            this.applyHighlight(highlight);
            this.saveHighlights().then(function () {
                self._suppressSelMenuUntil = 0;
                try { document.dispatchEvent(new CustomEvent('marks-changed', { detail: { contentHighlightsCurrent: true } })); } catch (e) {}
            }).catch(function () {
                self._suppressSelMenuUntil = 0;
                self._handleSaveError(pageKey);
            });
            return highlight.id;
        },

        updateHighlight: function (id, changes) {
            var h = this.highlights.find(function (x) { return x.id === id; });
            if (!h) return;
            if (changes.color     !== undefined) h.color     = changes.color;
            if (changes.underline !== undefined) h.underline = changes.underline;
            this._touchHighlight(h);
            var self = this, pageKey = this.getPageKey();
            this.saveHighlights().then(function () {
                if (self.getPageKey() === pageKey) self.restoreHighlights(true);
                try { document.dispatchEvent(new CustomEvent('marks-changed')); } catch (e) {}
            }).catch(function () {
                self._handleSaveError(pageKey);
            });
        },

        removeHighlight: function (id) {
            var removed = this.highlights.find(function (h) { return h.id === id && !h._paired; });
            this.highlights = this.highlights.filter(function (h) { return h.id !== id; });
            var self = this, pageKey = this.getPageKey();
            this.saveHighlights().then(function () {
                if (removed && window.BK && window.BK.SyncData) window.BK.SyncData.recordHighlightDeletion(pageKey, id, removed);
                if (self.getPageKey() === pageKey) self.restoreHighlights(true);
                try { document.dispatchEvent(new CustomEvent('marks-changed')); } catch (e) {}
            }).catch(function () {
                self._handleSaveError(pageKey);
            });
        },

        removeMark: function (id) {
            var h = this.highlights.find(function (x) { return x.id === id; });
            if (!h) return;
            h.color     = null;
            h.underline = false;
            this._touchHighlight(h);
            if (!h.note) {
                this.removeHighlight(id);
                return;
            }
            var self = this, pageKey = this.getPageKey();
            this.saveHighlights().then(function () {
                if (self.getPageKey() === pageKey) self.restoreHighlights(true);
                try { document.dispatchEvent(new CustomEvent('marks-changed')); } catch (e) {}
            }).catch(function () {
                self._handleSaveError(pageKey);
            });
        },

        saveNote: function (id, text) {
            var h = this.highlights.find(function (x) { return x.id === id; });
            if (!h) return;
            h.note = text || '';
            this._touchHighlight(h);
            if (!h.note && !h.color && !h.underline) {
                this.removeHighlight(id);
                return;
            }
            var self = this, pageKey = this.getPageKey();
            this.saveHighlights().then(function () {
                if (self.getPageKey() === pageKey) self.restoreHighlights(true);
                try { document.dispatchEvent(new CustomEvent('marks-changed')); } catch (e) {}
            }).catch(function () {
                self._handleSaveError(pageKey);
            });
        },

        removeNote: function (id) {
            this.saveNote(id, '');
        },

        clearAllHighlightsForce: function () {
            this.highlights = [];
            this.clearAllMarks();
            return BKStorage.getAllPages().then(function (pages) { return BKStorage.clear(pages); });
        },

});
