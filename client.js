/**
 * Browser half of dsh-session-deleter.
 *
 * - One native danger action in the session context menu ("删除会话") through
 *   `ctx.contextMenus.register`, so the shared Menu renders its row, hover/focus
 *   fills, danger colors, and the host's own trash glyph (the registered
 *   `workspace.delete` icon key). Its confirmation dialog offers moving the
 *   session to the trash or deleting it permanently.
 * - A confirmation dialog in the `shell.overlay` slot, driven by a tiny
 *   module-level request store; it mirrors the built-in archive confirmation,
 *   including the "stop running work first" hop when the Host reports activity,
 *   and tells the user up front when a session is still open (two-phase
 *   deletion).
 * - Direct `fetch` calls to the Host routes; all decisions stay on the Host.
 *
 * No Harness Client package is imported: React comes from the module table
 * and every style is component-local CSS over DSH theme tokens.
 * @module dsh-session-deleter/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-deleter',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /**
     * Locale namespace for this build. The Client locale registry refuses a
     * second registration for the same (namespace, locale) pair, and a hot
     * reload can leave the previous module instance's registration behind
     * (observed as raw `trash.title` keys in the page). A dedicated namespace
     * keeps each reload self-contained; the previous owner is disposed through
     * a page-global when one is available.
     */
    const NS = 'session-deleter.ui'
    const LOCALE_OWNER = '__dshSessionDeleterLocale'
    const ROUTE = 'api/session-deleter/delete'
    const OVERLAY_SLOT = 'shell.overlay'
    /** Main-column panel id of the Trash page; the sidebar panel list addresses it by the same id. */
    const PANEL_ID = 'session-deleter-trash'
    /** Host-registered trash glyph reused by the shared session menu. */
    const NATIVE_TRASH_ICON = 'workspace.delete'

    const DICTS = {
      zh: {
        'menu.delete': '删除会话',
        'dialog.trash.title': '删除会话',
        'dialog.trash.desc': '请选择如何处理会话“{title}”：移入回收站后可在侧边栏的“回收站”中恢复（默认保留 30 天）；永久删除将删除全部记录，无法恢复。',
        'dialog.children': '同时删除 {n} 个子代理会话。',
        'dialog.live.trash': '该会话仍驻留在 DSH 内存中（当前打开，或本次运行中打开过）：现在先停止它并从侧边栏隐藏；为避免与 DSH 的写入冲突，文件将在下次启动 DSH 时按所选方式处理（移入回收站或永久删除）。',
        'dialog.activity.title': '该会话仍有运行中的工作',
        'dialog.activity.desc': '继续操作会先停止下列工作，再按所选方式删除会话。',
        'dialog.activity.turn': '正在进行的模型回合',
        'dialog.activity.subagent.one': '{n} 个运行中的子代理',
        'dialog.activity.subagent.other': '{n} 个运行中的子代理',
        'dialog.activity.job.one': '{n} 个后台任务',
        'dialog.activity.job.other': '{n} 个后台任务',
        'dialog.activity.schedule.one': '{n} 个定时提醒',
        'dialog.activity.schedule.other': '{n} 个定时提醒',
        'dialog.activity.other.one': '{n} 项其他活动',
        'dialog.activity.other.other': '{n} 项其他活动',
        'dialog.cancel': '取消',
        'dialog.confirm.trash': '移入回收站',
        'dialog.confirm.permanent': '永久删除',
        'dialog.stop.trash': '停止并移入回收站',
        'dialog.stop.permanent': '停止并永久删除',
        'dialog.close': '关闭',
        'dialog.pending': '正在处理…',
        'toast.trashed': '会话已移入回收站',
        'toast.deleted': '会话已永久删除',
        'toast.deferred.trash': '会话已停止并隐藏；它仍被 DSH 占用，将在下次启动 DSH 时移入回收站',
        'toast.deferred.permanent': '会话已停止并隐藏；它仍被 DSH 占用，将在下次启动 DSH 时永久删除',
        'toast.partial.trash': '会话已移入回收站；{n} 个子代理会话仍被 DSH 占用，将在下次启动 DSH 时处理',
        'toast.partial.permanent': '会话已永久删除；{n} 个子代理会话仍被 DSH 占用，将在下次启动 DSH 时处理',
        'toast.failed': '删除会话失败',
        'error.notFound': '会话不存在或已被删除',
        'error.subagent': '子代理会话请从其父会话删除',
        'error.storage': '当前会话存储后端不受支持，无法删除',
        'error.unsafe': '会话目录位置异常，已取消删除',
        'trash.title': '回收站',
        'trash.desc': '通过会话菜单移入回收站的会话会显示在这里。条目默认保留 30 天，过期条目会在下次启动 DSH 时清理；恢复后会话回到原来的工作目录。',
        'trash.refresh': '刷新',
        'trash.empty': '回收站是空的',
        'trash.empty.desc': '在会话右键菜单中选择“删除会话”，想恢复的会话就会出现在这里。',
        'trash.loading': '正在读取…',
        'trash.loadFailed': '读取回收站失败',
        'trash.retry': '重试',
        'trash.count.one': '{n} 个会话',
        'trash.count.other': '{n} 个会话',
        'trash.deletedAt': '删除于 {when}',
        'trash.restore': '恢复',
        'trash.restoring': '恢复中…',
        'trash.restoreUnavailable': '缺少恢复信息，只能永久删除',
        'trash.purgeOne': '永久删除',
        'trash.purgeAll': '清空回收站',
        'trash.untitled': '（无标题）',
        'trash.noDirectory': '无工作目录',
        'trash.confirmOne.title': '永久删除这个会话？',
        'trash.confirmOne.desc': '将永久删除“{title}”在回收站中的全部记录，此操作无法恢复。',
        'trash.confirm.cwd': '原工作目录：{cwd}',
        'trash.confirm.deletedAt': '删除时间：{when}',
        'trash.confirmAll.title': '清空回收站？',
        'trash.confirmAll.desc': '将永久删除回收站中的 {n} 个会话，此操作无法恢复。',
        'trash.confirm.purgeOne': '永久删除',
        'trash.confirm.purgeAll': '全部永久删除',
        'trash.restored': '会话已恢复',
        'trash.restoredUngrouped': '会话已恢复（未归入工作区）',
        'trash.purged': '已永久删除',
        'trash.purgedAll': '回收站已清空',
        'trash.failed': '操作失败',
        'trash.error.notFound': '该回收站条目已不存在',
        'trash.error.sessionExists': '已存在相同 ID 的会话，无法恢复',
        'trash.error.unsafe': '原会话目录位置异常，已取消恢复',
      },
      en: {
        'menu.delete': 'Delete session',
        'dialog.trash.title': 'Delete session',
        'dialog.trash.desc': 'Choose how to handle “{title}”: moving it to the trash keeps it recoverable from Trash in the sidebar for 30 days by default; deleting it permanently removes all records and cannot be undone.',
        'dialog.children': '{n} subagent session(s) will be deleted as well.',
        'dialog.live.trash': 'This session is still held in DSH memory (open now, or opened earlier in this run): it is stopped and hidden right away. To avoid write conflicts with DSH, its files are handled the chosen way (moved to trash or deleted permanently) the next time DSH starts.',
        'dialog.activity.title': 'This session still has work running',
        'dialog.activity.desc': 'Continuing stops the work below first, then deletes the session as chosen.',
        'dialog.activity.turn': 'A model turn in progress',
        'dialog.activity.subagent.one': '{n} running subagent',
        'dialog.activity.subagent.other': '{n} running subagents',
        'dialog.activity.job.one': '{n} background job',
        'dialog.activity.job.other': '{n} background jobs',
        'dialog.activity.schedule.one': '{n} scheduled reminder',
        'dialog.activity.schedule.other': '{n} scheduled reminders',
        'dialog.activity.other.one': '{n} other activity',
        'dialog.activity.other.other': '{n} other activities',
        'dialog.cancel': 'Cancel',
        'dialog.confirm.trash': 'Move to trash',
        'dialog.confirm.permanent': 'Delete permanently',
        'dialog.stop.trash': 'Stop and move to trash',
        'dialog.stop.permanent': 'Stop and delete permanently',
        'dialog.close': 'Close',
        'dialog.pending': 'Working…',
        'toast.trashed': 'Session moved to the trash',
        'toast.deleted': 'Session deleted permanently',
        'toast.deferred.trash': 'Session stopped and hidden; it is still held by DSH and will move to the trash when DSH next starts',
        'toast.deferred.permanent': 'Session stopped and hidden; it is still held by DSH and will be deleted permanently when DSH next starts',
        'toast.partial.trash': 'Session moved to the trash; {n} subagent session(s) are still held by DSH and will be handled when DSH next starts',
        'toast.partial.permanent': 'Session deleted permanently; {n} subagent session(s) are still held by DSH and will be handled when DSH next starts',
        'toast.failed': 'Could not delete the session',
        'error.notFound': 'The session no longer exists',
        'error.subagent': 'Delete a subagent session from its parent session',
        'error.storage': 'This session storage backend is not supported',
        'error.unsafe': 'The session directory looks unexpected; nothing was deleted',
        'trash.title': 'Trash',
        'trash.desc': 'Sessions moved here from the session menu are kept for 30 days by default; expired entries are cleaned up the next time DSH starts. Restoring a session returns it to its workspace.',
        'trash.refresh': 'Refresh',
        'trash.empty': 'The trash is empty',
        'trash.empty.desc': 'Choose “Delete session” from a session’s context menu, and it will appear here ready to restore.',
        'trash.loading': 'Loading…',
        'trash.loadFailed': 'Could not load the trash',
        'trash.retry': 'Retry',
        'trash.count.one': '{n} session',
        'trash.count.other': '{n} sessions',
        'trash.deletedAt': 'Deleted {when}',
        'trash.restore': 'Restore',
        'trash.restoring': 'Restoring…',
        'trash.restoreUnavailable': 'Restore information is missing; this entry can only be deleted permanently',
        'trash.purgeOne': 'Delete permanently',
        'trash.purgeAll': 'Empty trash',
        'trash.untitled': '(untitled)',
        'trash.noDirectory': 'No workspace directory',
        'trash.confirmOne.title': 'Delete this session permanently?',
        'trash.confirmOne.desc': 'All trash records of “{title}” will be deleted permanently. This cannot be undone.',
        'trash.confirm.cwd': 'Original workspace: {cwd}',
        'trash.confirm.deletedAt': 'Deleted: {when}',
        'trash.confirmAll.title': 'Empty the trash?',
        'trash.confirmAll.desc': '{n} session(s) in the trash will be deleted permanently. This cannot be undone.',
        'trash.confirm.purgeOne': 'Delete permanently',
        'trash.confirm.purgeAll': 'Delete all permanently',
        'trash.restored': 'Session restored',
        'trash.restoredUngrouped': 'Session restored (not attached to a workspace)',
        'trash.purged': 'Deleted permanently',
        'trash.purgedAll': 'Trash emptied',
        'trash.failed': 'The operation failed',
        'trash.error.notFound': 'This trash entry no longer exists',
        'trash.error.sessionExists': 'A session with this id already exists; it cannot be restored',
        'trash.error.unsafe': 'The original session directory looks unexpected; restore was cancelled',
      },
    }

    /** @returns The active locale id, or `zh` when the service cannot be read. */
    function activeLocale(ctx) {
      try {
        const snapshot = ctx.locale.getLocale?.() ?? ctx.locale.getSnapshot?.()
        return typeof snapshot?.active === 'string' ? snapshot.active : 'zh'
      } catch {
        return 'zh'
      }
    }

    /** @returns The bundled template for `key` in the active language, never a raw key when one exists. */
    function localTemplate(ctx, key) {
      const preferred = String(activeLocale(ctx)).toLowerCase().startsWith('zh') ? DICTS.zh : DICTS.en
      const secondary = preferred === DICTS.zh ? DICTS.en : DICTS.zh
      for (const dict of [preferred, secondary]) {
        if (Object.prototype.hasOwnProperty.call(dict, key)) return dict[key]
      }
      return undefined
    }

    /** Fill `{name}` placeholders the same way the locale service does. */
    function fillParams(template, params) {
      return template.replace(/\{(\w+)\}/g, (match, name) => (
        params !== null && params !== undefined && Object.prototype.hasOwnProperty.call(params, name)
          ? String(params[name])
          : match
      ))
    }

    /**
     * Register this build's dictionaries and bind a translator. If another
     * instance left the namespace occupied, the bundled dictionaries still
     * answer every key instead of surfacing `trash.*` identifiers.
     */
    function createTranslator(ctx) {
      ctx.effect(() => {
        const previous = globalThis[LOCALE_OWNER]
        if (previous?.ns === NS) {
          try { previous.dispose?.() } catch { /* the previous registration may already be gone */ }
        }
        let dispose = null
        try {
          dispose = ctx.locale.register(NS, { zh: DICTS.zh, en: DICTS.en })
        } catch (error) {
          console.warn('session-deleter: locale registration failed; using bundled dictionaries', error)
        }
        const record = { ns: NS, dispose }
        globalThis[LOCALE_OWNER] = record
        return () => {
          try { dispose?.() } catch { /* the locale disposer is idempotent */ }
          if (globalThis[LOCALE_OWNER] === record) delete globalThis[LOCALE_OWNER]
        }
      }, 'session-deleter.locale')
      const bound = ctx.locale.bind(NS)
      return (key, params) => {
        let text
        try { text = bound(key, params) } catch { text = undefined }
        if (typeof text === 'string' && text !== key) return text
        const template = localTemplate(ctx, key)
        return template === undefined ? key : fillParams(template, params)
      }
    }

    // Shared plugin styles: dialogs mirror the host primitives; the Trash page
    // follows the Plugin Manager's management-list page pattern.
    const STYLES = `
.sd-overlay{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}
.sd-mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;backdrop-filter:var(--dsw-mask-blur,none);background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.4))}
.sd-dialog{position:relative;z-index:1;display:flex;flex-direction:column;gap:8px;width:min(380px,100%);max-height:100%;padding:0 0 24px;overflow:hidden;border-radius:var(--dsw-radius-panel,12px);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent,0 12px 32px rgba(0,0,0,.24));outline:none;font-family:inherit}
.sd-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 24px 12px}
.sd-dialog-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.sd-dialog-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:14px}
@media (hover:hover){.sd-dialog-close:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.sd-dialog-close:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.sd-dialog-desc{margin:0;padding:0 24px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.sd-dialog-body{display:flex;flex-direction:column;min-width:0;margin-top:12px;padding:0 24px;gap:6px}
.sd-dialog-note{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.sd-dialog-meta{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.sd-dialog-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.sd-dialog-status{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.sd-dialog-error{font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.sd-dialog-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;padding:12px 24px 0}

.sd-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md,8px);cursor:pointer;font-family:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);background:transparent}
.sd-btn:disabled{cursor:not-allowed;opacity:.4}
.sd-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
@media (hover:hover){.sd-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
.sd-btn--outline{border:0.5px solid transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsh-button-outline-color,var(--dsw-alias-border-l3))}
.sd-btn--danger{color:var(--dsw-alias-state-error-primary);--dsh-button-outline-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent);--dsw-alias-interactive-bg-hover:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}
.sd-btn--danger-primary{color:var(--dsw-alias-label-primary-foreground);background:var(--dsw-alias-state-error-primary)}
@media (hover:hover){.sd-btn--danger-primary:hover:not(:disabled){background:var(--dsw-alias-state-error-primary)}}
.sd-btn--sm{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;line-height:18px}
.sd-btn-icon{display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;flex:none}
.sd-icon{display:inline-flex;flex:none;width:12px;height:12px}

.sd-page{box-sizing:border-box;height:100%;overflow-y:auto;padding:28px clamp(24px,4vw,48px) 48px;font-family:inherit;color:var(--dsw-alias-label-primary)}
.sd-page-inner{max-width:960px;margin:0 auto;display:flex;flex-direction:column;gap:20px}
.sd-page-head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:16px}
.sd-page-heading{min-width:0;flex:1 1 280px}
.sd-page-title-row{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.sd-page-title{margin:0;font-size:20px;line-height:28px;font-weight:500}
.sd-page-title:focus{outline:none}
.sd-page-count{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;background:var(--dsw-alias-bg-skeleton);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.sd-page-desc{margin:6px 0 0;max-width:560px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.sd-toolbar{display:flex;flex:none;align-items:center;gap:8px}

.sd-error{display:flex;align-items:center;gap:10px;padding:10px 12px;border:0.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 18%,transparent);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-interactive-bg-hover-danger)}
.sd-error-icon{flex:none;display:inline-flex;color:var(--dsw-alias-state-error-primary)}
.sd-error-text{flex:1;min-width:0;margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}

.sd-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:2px}
.sd-item,.sd-skeleton-row{display:flex;align-items:center;gap:14px;min-width:0;margin:0 -8px;padding:8px;border-radius:var(--dsw-radius-xl,20px)}
@media (hover:hover){.sd-item:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.sd-item-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;box-sizing:border-box;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,12px);color:var(--dsw-alias-label-secondary)}
.sd-item-glyph{width:18px;height:18px}
.sd-item-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.sd-item-title{font-size:14px;line-height:20px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sd-item-meta{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.sd-meta-cwd{display:inline-flex;align-items:center;gap:4px;min-width:0}
.sd-meta-cwd-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sd-meta-sep{flex:none;color:var(--dsw-alias-label-caption)}
.sd-meta-time{flex:none;display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.sd-item-actions{display:flex;flex:none;align-items:center;gap:6px}

.sd-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:64px 24px;text-align:center}
.sd-empty-icon{display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;margin-bottom:6px;border-radius:999px;background:var(--dsw-alias-bg-skeleton);color:var(--dsw-alias-label-secondary)}
.sd-empty-glyph{width:24px;height:24px}
.sd-empty-title{margin:0;font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}
.sd-empty-desc{margin:0;max-width:360px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}

.sd-skeleton{display:flex;flex-direction:column;gap:2px}
.sd-skeleton-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:7px}
.sd-skeleton-icon{flex:none;width:40px;height:40px;border-radius:var(--dsw-radius-md,12px)}
.sd-skeleton-line{height:12px;border-radius:var(--dsw-radius-xs,4px)}
.sd-skeleton-line--title{width:min(180px,45%)}
.sd-skeleton-line--meta{width:min(320px,70%)}
.sd-skeleton-fill{background:var(--dsw-alias-bg-skeleton);animation:sd-pulse 2s cubic-bezier(.36,0,.64,1) infinite}
.sd-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.sd-spin{animation:sd-spin .9s linear infinite}
@keyframes sd-spin{to{transform:rotate(360deg)}}
@keyframes sd-pulse{0%{opacity:1}40%{opacity:.6}80%,100%{opacity:1}}
@media (prefers-reduced-motion:reduce){.sd-spin,.sd-skeleton-fill{animation:none}}
@media (max-width:767px){.sd-page{padding:20px 20px 32px}}
@media (max-width:640px){
  .sd-page-head{gap:12px}
  .sd-toolbar{width:100%;flex-wrap:wrap}
  .sd-item{flex-wrap:wrap;align-items:flex-start}
  .sd-item-main{flex:1 1 180px}
  .sd-item-meta{flex-wrap:wrap;row-gap:2px}
  .sd-item-actions{flex:1 1 100%;padding-left:54px;justify-content:flex-start;flex-wrap:wrap}
}
`

    /** The one pending confirmation; the menu writes it, the dialog reads it. */
    const requests = (() => {
      let current = null
      const listeners = new Set()
      return {
        get: () => current,
        set(value) {
          current = value
          for (const listener of listeners) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    /** @param body - Deletion request. @returns The Host result. @throws Error with `code` and optional `activity`. */
    async function callDelete(body) {
      const response = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        const failure = new Error(payload?.error?.message ?? `HTTP ${response.status}`)
        failure.code = payload?.error?.code ?? 'internal'
        failure.activity = payload?.error?.activity
        throw failure
      }
      return payload
    }

    const TRASH_ROUTES = { list: 'api/session-deleter/trash', restore: 'api/session-deleter/restore', purge: 'api/session-deleter/purge' }

    /** @param path - Route under the shared API channel. @param body - JSON body; omit for GET. @returns Parsed JSON. @throws Error with `code`. */
    async function callJson(path, body) {
      const response = await fetch(path, body === undefined
        ? { method: 'GET' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        const failure = new Error(payload?.error?.message ?? `HTTP ${response.status}`)
        failure.code = payload?.error?.code ?? 'internal'
        throw failure
      }
      return payload
    }

    function TrashIcon({ filled = false, size = 14, className = 'sd-icon' }) {
      return h(
        'svg',
        { className, viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', fill: 'currentColor' },
        h('path', {
          fillRule: 'evenodd',
          d: filled
            ? 'M6 1.5h4a.75.75 0 0 1 .75.75V3h2.5a.75.75 0 0 1 0 1.5h-.72l-.66 8.6A1.5 1.5 0 0 1 10.38 14.5H5.62a1.5 1.5 0 0 1-1.49-1.4L3.47 4.5h-.72a.75.75 0 0 1 0-1.5h2.5v-.75A.75.75 0 0 1 6 1.5Zm1.25 4.75a.6.6 0 0 0-.6.6v4.4a.6.6 0 0 0 1.2 0V6.85a.6.6 0 0 0-.6-.6Zm2.5 0a.6.6 0 0 0-.6.6v4.4a.6.6 0 0 0 1.2 0V6.85a.6.6 0 0 0-.6-.6Z'
            : 'M6 1.5h4a.75.75 0 0 1 .75.75V3h2.5a.75.75 0 0 1 0 1.5h-.72l-.66 8.6A1.5 1.5 0 0 1 10.38 14.5H5.62a1.5 1.5 0 0 1-1.49-1.4L3.47 4.5h-.72a.75.75 0 0 1 0-1.5h2.5v-.75A.75.75 0 0 1 6 1.5ZM4.98 4.5l.65 8.47 5.74-.03.65-8.44H4.98Z',
        }),
      )
    }

    function RefreshIcon({ size = 14, className = 'sd-icon' }) {
      return h(
        'svg',
        { className, viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36L21 8' }),
        h('path', { d: 'M21 3v5h-5' }),
      )
    }

    function FolderIcon({ size = 12, className = 'sd-icon' }) {
      return h(
        'svg',
        { className, viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M2 5.25C2 4.56 2.56 4 3.25 4h2.6c.33 0 .65.13.88.37L7.94 5.5h4.81c.69 0 1.25.56 1.25 1.25v5.5c0 .69-.56 1.25-1.25 1.25H3.25c-.69 0-1.25-.56-1.25-1.25v-7z' }),
      )
    }

    function ClockIcon({ size = 12, className = 'sd-icon' }) {
      return h(
        'svg',
        { className, viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('circle', { cx: 8, cy: 8, r: 5.5 }),
        h('path', { d: 'M8 4.75V8l2.1 1.3' }),
      )
    }

    function AlertIcon({ size = 16, className = 'sd-error-glyph' }) {
      return h(
        'svg',
        { className, viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('circle', { cx: 8, cy: 8, r: 6.25 }),
        h('path', { d: 'M8 4.5v4.25' }),
        h('path', { d: 'M8 11.25h.01' }),
      )
    }

    /**
     * One confirmation; state dies with the request. Portaled to `body` like
     * the host's own dialogs so no ancestor transform or clip can move it.
     */
    function ConfirmForm({ request, settle, t, notify }) {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [blocked, setBlocked] = useState(null)
      const [activity, setActivity] = useState(null)
      const [children, setChildren] = useState(0)
      const [live, setLive] = useState(false)
      const cancelRef = useRef(null)
      const dialogRef = useRef(null)

      // A refusal the Host can already foresee (unsupported storage, subagent
      // session) is shown immediately and disables the confirm button.
      useEffect(() => {
        let active = true
        callDelete({ sessionId: request.sessionId, mode: 'trash', dryRun: true }).then(
          (preview) => {
            if (!active || !Array.isArray(preview?.targets)) return
            const rows = preview.targets
            setChildren(rows.length - 1)
            setLive(rows.some((row) => row.sessionId === request.sessionId && row.live === true))
          },
          (failure) => {
            if (active) setBlocked(messageFor(failure, t))
          },
        )
        return () => { active = false }
      }, [request.sessionId, t])

      // Initial focus, Escape, Tab cycling inside the dialog, and focus restore.
      useEffect(() => {
        const previous = document.activeElement
        cancelRef.current?.focus()
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (!busy) settle()
            return
          }
          if (event.key !== 'Tab' || dialogRef.current === null) return
          const focusable = [...dialogRef.current.querySelectorAll('button:not(:disabled)')]
          if (focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          const current = document.activeElement
          if (event.shiftKey && (current === first || !dialogRef.current.contains(current))) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && current === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('keydown', onKey)
          if (previous instanceof HTMLElement && document.contains(previous)) previous.focus()
        }
      }, [busy, settle])

      const close = useCallback(() => {
        if (!busy) settle()
      }, [busy, settle])

      const run = async (mode) => {
        setBusy(true)
        setError(null)
        try {
          const result = await callDelete({
            sessionId: request.sessionId,
            mode,
            stopActivity: activity !== null,
            title: request.displayTitle,
          })
          notify(result)
          settle()
        } catch (failure) {
          if (failure.code === 'active' && Array.isArray(failure.activity)) {
            setActivity(failure.activity)
          } else {
            setError(messageFor(failure, t))
          }
        } finally {
          setBusy(false)
        }
      }

      const activityLines = activity === null ? [] : describeActivity(activity, t)
      const disabled = busy || blocked !== null

      return createPortal(
        h(
          'div',
          { className: 'sd-overlay', role: 'presentation' },
          h('style', null, STYLES),
          h('div', { className: 'sd-mask', 'aria-hidden': 'true', onClick: close }),
          h(
            'div',
            { ref: dialogRef, className: 'sd-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('dialog.trash.title'), tabIndex: -1 },
            h(
              'div',
              { className: 'sd-dialog-head' },
              h('h2', { className: 'sd-dialog-title' }, t('dialog.trash.title')),
              h('button', { type: 'button', className: 'sd-dialog-close', 'aria-label': t('dialog.close'), disabled: busy, onClick: close }, '✕'),
            ),
            h('p', { className: 'sd-dialog-desc' }, t('dialog.trash.desc', { title: request.displayTitle || request.sessionId })),
            h(
              'div',
              { className: 'sd-dialog-body' },
              live && h('p', { className: 'sd-dialog-note' }, t('dialog.live.trash')),
              children > 0 && h('p', { className: 'sd-dialog-note' }, t('dialog.children', { n: children })),
            ),
            activityLines.length > 0 && h(
              'div',
              { className: 'sd-dialog-body' },
              h('p', { className: 'sd-dialog-note', style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('dialog.activity.title')),
              h('p', { className: 'sd-dialog-note' }, t('dialog.activity.desc')),
              h('ul', { className: 'sd-dialog-list' }, activityLines.map((line, index) => h('li', { key: `${line}-${index}` }, line))),
            ),
            busy && h('div', { className: 'sd-dialog-body sd-dialog-status', role: 'status' }, t('dialog.pending')),
            (blocked ?? error) !== null && h('div', { className: 'sd-dialog-body sd-dialog-error', role: 'alert' }, blocked ?? error),
            h(
              'div',
              { className: 'sd-dialog-foot' },
              h('button', { ref: cancelRef, type: 'button', className: 'sd-btn sd-btn--outline', disabled: busy, onClick: close }, t('dialog.cancel')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'sd-btn sd-btn--outline',
                  disabled,
                  onClick: () => { void run('trash') },
                },
                activity === null ? t('dialog.confirm.trash') : t('dialog.stop.trash'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'sd-btn sd-btn--danger-primary',
                  disabled,
                  onClick: () => { void run('permanent') },
                },
                activity === null ? t('dialog.confirm.permanent') : t('dialog.stop.permanent'),
              ),
            ),
          ),
        ),
        document.body,
      )
    }

    /** The overlay entry: nothing while no confirmation is pending. */
    function ConfirmDialog({ settle, t, notify }) {
      const [request, setRequest] = useState(requests.get)
      useEffect(() => requests.subscribe(() => setRequest(requests.get())), [])
      if (request === null || request === undefined) return null
      return h(ConfirmForm, { key: request.sessionId, request, settle, t, notify })
    }

    /** A pending destructive confirmation raised from the trash page. */
    const confirms = (() => {
      let current = null
      let sequence = 0
      const listeners = new Set()
      return {
        get: () => current,
        set(value) {
          current = value
          for (const listener of listeners) listener()
        },
        raise(request) {
          confirms.set({ ...request, key: ++sequence })
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    /** Generic confirmation: title, description, one confirm button; `run` settles it. */
    function GenericConfirmForm({ confirm, t }) {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const cancelRef = useRef(null)
      const dialogRef = useRef(null)
      const settle = useCallback(() => { if (!busy) confirms.set(null) }, [busy])

      useEffect(() => {
        const previous = document.activeElement
        cancelRef.current?.focus()
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (!busy) confirms.set(null)
            return
          }
          if (event.key !== 'Tab' || dialogRef.current === null) return
          const focusable = [...dialogRef.current.querySelectorAll('button:not(:disabled)')]
          if (focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          const current = document.activeElement
          if (event.shiftKey && (current === first || !dialogRef.current.contains(current))) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && current === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('keydown', onKey)
          if (previous instanceof HTMLElement && document.contains(previous)) previous.focus()
        }
      }, [busy])

      const run = async () => {
        setBusy(true)
        setError(null)
        try {
          await confirm.run()
          confirms.set(null)
        } catch (failure) {
          setError(messageFor(failure, t, 'trash.failed'))
        } finally {
          setBusy(false)
        }
      }

      return createPortal(
        h(
          'div',
          { className: 'sd-overlay', role: 'presentation' },
          h('style', null, STYLES),
          h('div', { className: 'sd-mask', 'aria-hidden': 'true', onClick: settle }),
          h(
            'div',
            { ref: dialogRef, className: 'sd-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': confirm.title, tabIndex: -1 },
            h(
              'div',
              { className: 'sd-dialog-head' },
              h('h2', { className: 'sd-dialog-title' }, confirm.title),
              h('button', { type: 'button', className: 'sd-dialog-close', 'aria-label': t('dialog.close'), disabled: busy, onClick: settle }, '✕'),
            ),
            h('p', { className: 'sd-dialog-desc' }, confirm.description),
            Array.isArray(confirm.details) && confirm.details.length > 0 && h(
              'div',
              { className: 'sd-dialog-body' },
              confirm.details.map((line, index) => h('p', { key: `${index}:${line}`, className: 'sd-dialog-meta' }, line)),
            ),
            busy && h('div', { className: 'sd-dialog-body sd-dialog-status', role: 'status' }, t('dialog.pending')),
            error !== null && h('div', { className: 'sd-dialog-body sd-dialog-error', role: 'alert' }, error),
            h(
              'div',
              { className: 'sd-dialog-foot' },
              h('button', { ref: cancelRef, type: 'button', className: 'sd-btn sd-btn--outline', disabled: busy, onClick: settle }, t('dialog.cancel')),
              h(
                'button',
                { type: 'button', className: `sd-btn ${confirm.danger ? 'sd-btn--danger-primary' : 'sd-btn--outline'}`, disabled: busy, onClick: () => { void run() } },
                confirm.confirmLabel,
              ),
            ),
          ),
        ),
        document.body,
      )
    }

    /** The second overlay entry: generic confirmations only while one is pending. */
    function GenericConfirmDialog({ t }) {
      const [confirm, setConfirm] = useState(confirms.get)
      useEffect(() => confirms.subscribe(() => setConfirm(confirms.get())), [])
      if (confirm === null || confirm === undefined) return null
      return h(GenericConfirmForm, { key: confirm.key, confirm, t })
    }

    /** Format an ISO timestamp in the active UI language; keep the string when unparsable. */
    function formatWhen(iso, localeId) {
      const time = Date.parse(iso)
      if (Number.isNaN(time)) return iso
      const tag = String(localeId || '').toLowerCase().startsWith('zh') ? 'zh-CN' : (localeId || undefined)
      try {
        return new Date(time).toLocaleString(tag, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      } catch {
        return new Date(time).toLocaleString()
      }
    }

    /** The Trash management page shown in the main column. */
    function TrashPage({ t, notify, confirm, formatTime }) {
      const [entries, setEntries] = useState(null)
      const [error, setError] = useState(null)
      const [refreshing, setRefreshing] = useState(false)
      const [busy, setBusy] = useState(null)
      const [focusTick, setFocusTick] = useState(0)
      const mountedRef = useRef(true)
      const headingRef = useRef(null)

      useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      // Return keyboard focus to the page heading after an entry disappears.
      useEffect(() => {
        if (focusTick === 0) return
        const heading = headingRef.current
        if (heading !== null && typeof heading.focus === 'function') heading.focus({ preventScroll: true })
      }, [focusTick])

      const load = useCallback(async () => {
        setError(null)
        setRefreshing(true)
        try {
          const result = await callJson(TRASH_ROUTES.list)
          if (!mountedRef.current) return
          setEntries(Array.isArray(result?.entries) ? result.entries : [])
        } catch (failure) {
          console.warn('session-deleter: could not load the trash', failure)
          if (mountedRef.current) setError(t('trash.loadFailed'))
        } finally {
          if (mountedRef.current) setRefreshing(false)
        }
      }, [t])

      useEffect(() => { void load() }, [load])

      /** The Host can restore an entry only when both halves of its provenance exist. */
      const restorable = (entry) => typeof entry.sessionId === 'string' && typeof entry.originalDir === 'string'

      const restore = async (entry) => {
        if (!restorable(entry)) return
        setBusy({ id: entry.id, kind: 'restore' })
        try {
          const result = await callJson(TRASH_ROUTES.restore, { id: entry.id })
          notify(result?.workspaceId ? t('trash.restored') : t('trash.restoredUngrouped'), true)
          await load()
          setFocusTick((tick) => tick + 1)
        } catch (failure) {
          notify(messageFor(failure, t, 'trash.failed'), false)
          if (failure.code === 'not-found') await load()
        } finally {
          setBusy(null)
        }
      }

      const title = (entry) => entry.title || t('trash.untitled')

      const purgeOne = (entry) => confirm({
        title: t('trash.confirmOne.title'),
        description: t('trash.confirmOne.desc', { title: title(entry) }),
        details: [
          t('trash.confirm.cwd', { cwd: entry.cwd || t('trash.noDirectory') }),
          t('trash.confirm.deletedAt', { when: formatTime(entry.deletedAt) }),
        ],
        confirmLabel: t('trash.confirm.purgeOne'),
        danger: true,
        run: async () => {
          await callJson(TRASH_ROUTES.purge, { id: entry.id })
          notify(t('trash.purged'), true)
          await load()
          setFocusTick((tick) => tick + 1)
        },
      })

      const purgeAll = () => confirm({
        title: t('trash.confirmAll.title'),
        description: t('trash.confirmAll.desc', { n: entries?.length ?? 0 }),
        confirmLabel: t('trash.confirm.purgeAll'),
        danger: true,
        run: async () => {
          await callJson(TRASH_ROUTES.purge, {})
          notify(t('trash.purgedAll'), true)
          await load()
          setFocusTick((tick) => tick + 1)
        },
      })

      const hasEntries = entries !== null && entries.length > 0
      const countLabel = hasEntries
        ? (entries.length === 1 ? t('trash.count.one', { n: entries.length }) : t('trash.count.other', { n: entries.length }))
        : null

      return h(
        'div',
        { className: 'sd-page', 'aria-busy': refreshing || entries === null },
        h('style', null, STYLES),
        h(
          'div',
          { className: 'sd-page-inner' },
          h(
            'header',
            { className: 'sd-page-head' },
            h(
              'div',
              { className: 'sd-page-heading' },
              h(
                'div',
                { className: 'sd-page-title-row' },
                h('h1', { ref: headingRef, className: 'sd-page-title', tabIndex: -1 }, t('trash.title')),
                countLabel !== null && h('span', { className: 'sd-page-count' }, countLabel),
              ),
              h('p', { className: 'sd-page-desc' }, t('trash.desc')),
            ),
            h(
              'div',
              { className: 'sd-toolbar' },
              h(
                'button',
                { type: 'button', className: 'sd-btn sd-btn--sm sd-btn--outline', disabled: refreshing, onClick: () => { void load() } },
                h('span', { className: `sd-btn-icon${refreshing ? ' sd-spin' : ''}` }, h(RefreshIcon, { size: 12 })),
                t('trash.refresh'),
              ),
              hasEntries && h(
                'button',
                { type: 'button', className: 'sd-btn sd-btn--sm sd-btn--outline sd-btn--danger', disabled: busy !== null || refreshing, onClick: purgeAll },
                h('span', { className: 'sd-btn-icon' }, h(TrashIcon, { size: 12 })),
                t('trash.purgeAll'),
              ),
            ),
          ),
          error !== null && h(
            'div',
            { className: 'sd-error', role: 'alert' },
            h('span', { className: 'sd-error-icon' }, h(AlertIcon)),
            h('p', { className: 'sd-error-text' }, error),
            h(
              'button',
              { type: 'button', className: 'sd-btn sd-btn--sm sd-btn--outline', disabled: refreshing, onClick: () => { void load() } },
              t('trash.retry'),
            ),
          ),
          entries === null && error === null && h(
            'div',
            { className: 'sd-skeleton', role: 'status', 'aria-label': t('trash.loading') },
            h('span', { className: 'sd-sr' }, t('trash.loading')),
            [0, 1, 2].map((index) => h(
              'div',
              { key: index, className: 'sd-skeleton-row', 'aria-hidden': 'true' },
              h('span', { className: 'sd-skeleton-icon sd-skeleton-fill' }),
              h(
                'span',
                { className: 'sd-skeleton-main' },
                h('span', { className: 'sd-skeleton-line sd-skeleton-line--title sd-skeleton-fill' }),
                h('span', { className: 'sd-skeleton-line sd-skeleton-line--meta sd-skeleton-fill' }),
              ),
            )),
          ),
          entries !== null && entries.length === 0 && error === null && h(
            'div',
            { className: 'sd-empty' },
            h('span', { className: 'sd-empty-icon' }, h(TrashIcon, { size: 24, className: 'sd-empty-glyph' })),
            h('p', { className: 'sd-empty-title' }, t('trash.empty')),
            h('p', { className: 'sd-empty-desc' }, t('trash.empty.desc')),
          ),
          hasEntries && h(
            'ul',
            { className: 'sd-list' },
            entries.map((entry) => {
              const restoring = busy?.id === entry.id && busy?.kind === 'restore'
              const cwd = entry.cwd || t('trash.noDirectory')
              const canRestore = restorable(entry)
              return h(
                'li',
                { key: entry.id, className: 'sd-item' },
                h('span', { className: 'sd-item-icon', 'aria-hidden': 'true' }, h(TrashIcon, { size: 18, className: 'sd-item-glyph' })),
                h(
                  'div',
                  { className: 'sd-item-main' },
                  h('div', { className: 'sd-item-title', title: title(entry) }, title(entry)),
                  h(
                    'div',
                    { className: 'sd-item-meta' },
                    h(
                      'span',
                      { className: 'sd-meta-cwd', title: cwd },
                      h(FolderIcon, { size: 12 }),
                      h('span', { className: 'sd-meta-cwd-text' }, cwd),
                    ),
                    h('span', { className: 'sd-meta-sep', 'aria-hidden': 'true' }, '·'),
                    h(
                      'span',
                      { className: 'sd-meta-time' },
                      h(ClockIcon, { size: 12 }),
                      t('trash.deletedAt', { when: formatTime(entry.deletedAt) }),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'sd-item-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'sd-btn sd-btn--sm sd-btn--outline',
                      disabled: busy !== null || refreshing || !canRestore,
                      title: canRestore ? undefined : t('trash.restoreUnavailable'),
                      onClick: () => { void restore(entry) },
                    },
                    restoring ? t('trash.restoring') : t('trash.restore'),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'sd-btn sd-btn--sm sd-btn--outline sd-btn--danger', disabled: busy !== null || refreshing, onClick: () => purgeOne(entry) },
                    t('trash.purgeOne'),
                  ),
                ),
              )
            }),
          ),
        ),
      )
    }

    /** Sidebar panel-list glyph for the Trash page. */
    function PanelIcon({ size }) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', fill: 'currentColor' },
        h('path', {
          fillRule: 'evenodd',
          d: 'M6 1.5h4a.75.75 0 0 1 .75.75V3h2.5a.75.75 0 0 1 0 1.5h-.72l-.66 8.6A1.5 1.5 0 0 1 10.38 14.5H5.62a1.5 1.5 0 0 1-1.49-1.4L3.47 4.5h-.72a.75.75 0 0 1 0-1.5h2.5v-.75A.75.75 0 0 1 6 1.5Zm1.25 4.75a.6.6 0 0 0-.6.6v4.4a.6.6 0 0 0 1.2 0V6.85a.6.6 0 0 0-.6-.6Zm2.5 0a.6.6 0 0 0-.6.6v4.4a.6.6 0 0 0 1.2 0V6.85a.6.6 0 0 0-.6-.6Z',
        }),
      )
    }

    /** Map the Host's activity report to one line per family. */
    function describeActivity(activity, t) {
      const lines = []
      for (const entry of activity) {
        for (const family of entry?.activity ?? []) {
          if (family.kind === 'turn') {
            lines.push(t('dialog.activity.turn'))
            continue
          }
          const n = Array.isArray(family.items) ? family.items.length : 1
          const plural = n === 1 ? 'one' : 'other'
          const known = ['subagent', 'job', 'schedule'].includes(family.kind)
          lines.push(t(known ? `dialog.activity.${family.kind}.${plural}` : `dialog.activity.other.${plural}`, { n }))
        }
      }
      return lines
    }

    /** User-facing text for a failure; unexpected details go to the console only. */
    function messageFor(failure, t, fallbackKey = 'toast.failed') {
      switch (failure.code) {
        case 'not-found': return fallbackKey === 'toast.failed' ? t('error.notFound') : t('trash.error.notFound')
        case 'subagent-owned': return t('error.subagent')
        case 'unsupported-storage': return t('error.storage')
        case 'unsafe-path': return fallbackKey === 'toast.failed' ? t('error.unsafe') : t('trash.error.unsafe')
        case 'session-exists': return t('trash.error.sessionExists')
        case 'restore-failed': return t('trash.failed')
        default:
          console.warn('session-deleter: request failed', failure)
          return t(fallbackKey)
      }
    }

    /** Tell the user how the deletion went through the shared toast. */
    function notifyResult(contextMenus, result, t) {
      const mode = result?.mode === 'permanent' ? 'permanent' : 'trash'
      const deferred = (result?.targets ?? []).filter((target) => target.status === 'deferred').length
      if (result?.status === 'deferred') contextMenus.notify(t(`toast.deferred.${mode}`), true)
      else if (result?.status === 'partial') contextMenus.notify(t(`toast.partial.${mode}`, { n: deferred }), true)
      else if (result?.status === 'trashed') contextMenus.notify(t('toast.trashed'), true)
      else contextMenus.notify(t('toast.deleted'), true)
    }

    return {
      inject: ['slots', 'locale', 'contextMenus'],
      apply(ctx) {
        const t = createTranslator(ctx)
        const formatTime = (iso) => formatWhen(iso, activeLocale(ctx))
        const settle = () => requests.set(null)
        const notify = (result) => notifyResult(ctx.contextMenus, result, t)

        // Structured session menu actions: the shared Menu renders the rows,
        // danger colors, host trash glyph, keyboard navigation, and dismissal.
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session-deleter',
          target: 'session',
          order: 550,
          observe: () => [ctx.locale],
          resolve: ({ sessionId, displayTitle }) => [
            {
              id: 'delete',
              label: t('menu.delete'),
              icon: { key: NATIVE_TRASH_ICON },
              danger: true,
              separatorBefore: true,
              run: () => { requests.set({ sessionId, displayTitle }) },
            },
          ],
        }), 'session-deleter: session menu actions')
        ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register(
          { name: OVERLAY_SLOT, id: 'session-deleter.dialog', order: 300 },
          () => h(ConfirmDialog, { settle, t, notify }),
        ))
        ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register(
          { name: OVERLAY_SLOT, id: 'session-deleter.confirm', order: 301 },
          () => h(GenericConfirmDialog, { t }),
        ))

        // The Trash page: a sidebar panel entry that opens the main-column page keyed by the same id.
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 50, label: () => t('trash.title'), locale: NS },
          PanelIcon,
        ))
        ctx.slots.inject('main', () => ctx.slots.register(
          { name: 'main', key: PANEL_ID, locale: NS },
          () => h(TrashPage, { t, notify, confirm: confirms.raise, formatTime }),
        ))
      },
    }
  },
})
