/* dsh-lens · DSH 设置面板页面（浏览器半边，手写 lazy-CJS 客户端模块）
 *
 * 由 dsh-client-modules 从 profile 根层插件行（dsh.client.platform = web）加载：
 *   模块 id = 包名 dsh-lens；只 require('react')（宿主基座内置）；零 @deepseek-ai/* 依赖。
 *
 * 页面挂载到 DSH 设置弹窗的 settings.section slot（导航名「Lens」），提供四项设置：
 *   1. 给 Agent 定的规矩（rules）：保存后经系统提示动态段（order 124）自动注入模型上下文；
 *   2. Lens 工具授权（toolAuth）：每次调用都询问（ask）/ 本会话询问一次（session）/ 直接允许（allow）；
 *      前两档由宿主 tools/pre-execute 触发、经 approval/request 接管，用独立置顶弹窗（engine/auth_prompt.py）确认，不需要切回 DSH 页面；
 *   3. 打字方式（typingMode）：一点一点慢慢打（gradual → swift）/ 一次性全部输入（instant → turbo）；
 *   4. 说话时屏蔽其他应用声音（voiceMuteOthers）：按说话热键录音期间临时静音其他应用（抖音/浏览器/音乐等），说完自动恢复。
 * 数据读写走 Host 路由 GET/POST /lens/settings（owner only），每次保存立即写 <home>/settings.json。
 *
 * 另外在侧栏会话行挂两处小控件（语音目标）：悬停会话行时的麦克风按钮（单击 = 下一条语音发它；
 * 2 秒内连点两下 = 锁定，之后所有语音都发它；再点取消），以及选中行时间旁的「下一条 / 锁定」角标。
 * 语音目标读写走 Host 路由 GET/POST /lens/voice-target（owner only）；界面只显示标题，不显示 session ID。
 */
window.__ModuleLoader__.load({
  id: 'dsh-lens',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var React = require('react');
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useCallback = React.useCallback;
    var useRef = React.useRef;

    var NS = 'settings.lens';
    var SETTINGS_ROUTE = '/lens/settings';
    var VOICE_TARGET_ROUTE = '/lens/voice-target';
    var STYLE_ID = 'dsh-lens-settings-style';

    var zh = {
      nav: 'Lens',
      title: 'Lens 设置',
      intro: '管理模型使用 Lens 工具操控电脑的规矩与授权。保存后立即生效（下一次模型步或工具调用起）。',
      rulesTitle: '给 Agent 定的规矩',
      rulesHint: '保存后自动注入模型的系统提示。例如：操作前先确认当前窗口、哪些软件不要动、做完后要汇报什么。',
      rulesPlaceholder: '例如：动任何文件之前先问我；不要操作微信；每次操作前先说明你要做什么。',
      authTitle: 'Lens 工具授权',
      authHint: '模型调用 lens / lens_* 工具（看屏幕、动鼠标键盘、流程工具等）前如何征得你的同意；前两档的确认弹窗会显示在所有窗口最上面，不需要切回 DSH 页面。',
      authAsk: '每次调用都询问',
      authAskDesc: '每次调用 Lens 工具前，都会在屏幕最上方弹出置顶授权通知，直接点「允许」或「拒绝」，不需要回到 DSH 页面；拒绝则本次不执行。',
      authSession: '本会话询问一次',
      authSessionDesc: '每个会话第一次调用 Lens 工具时，在屏幕最上方弹窗询问是否允许本会话往后使用 Lens 工具；同意后本会话后续调用不再询问。新会话或重启后会重新询问。',
      authAllow: '直接允许',
      authAllowDesc: '模型可以直接调用 Lens 工具操控电脑（默认），不弹窗。',
      typingTitle: '打字方式',
      typingHint: '模型用 Lens 输入文字（type）时的默认节奏；模型在单次调用里显式指定 pace / cps 时仍以调用为准。',
      typingGradual: '一点一点慢慢打',
      typingGradualDesc: '逐字输入（swift，默认，稳定可靠）。',
      typingInstant: '一次性全部输入',
      typingInstantDesc: '整段文字一次注入（turbo，最快，长文本或慢应用可能丢字）。',
      voiceMuteTitle: '说话时屏蔽其他应用声音',
      voiceMuteHint: '按说话热键录音期间，临时静音抖音、浏览器、音乐等其他应用的声音，说完或取消后自动恢复；不影响 Lens 自己的提示音。仅 Windows 生效。',
      voiceMuteOn: '录音时静音其他应用',
      voiceMuteOnDesc: '说话期间把其他正在出声的应用临时静音，结束后自动恢复（默认，推荐）。',
      voiceMuteOff: '保持其他应用正常出声',
      voiceMuteOffDesc: '说话时其他应用照常播放，可能和你的说话声混在一起。',
      voiceAria: '语音发给此会话',
      voiceClickHint: '语音发到此会话：单击 = 下一条语音发它；2 秒内连点两下 = 锁定（之后所有语音都发它）',
      voiceOnce: '下一条语音将发到此会话',
      voiceOnceHint: '下一条语音将发到此会话；再点一下取消，2 秒内连点两下改为锁定',
      voiceLocked: '语音已锁定到此会话',
      voiceLockedHint: '之后的语音都会发到此会话；点一下取消锁定',
      voiceBadgeOnce: '下一条',
      voiceBadgeOnceTitle: '下一条语音将发到此会话',
      voiceBadgeLocked: '锁定',
      voiceBadgeLockedTitle: '语音已锁定到此会话（点会话行上的麦克风按钮取消）',
      save: '保存',
      saving: '保存中…',
      discard: '放弃修改',
      unsavedNote: '有未保存的修改',
      savedNote: '已保存，立即生效',
      loading: '正在读取设置…',
      retry: '重试',
      loadFailed: '读取设置失败',
      errForbidden: '没有权限（仅本机所有者可修改 Lens 设置）',
      errBadRequest: '设置值不合法，请检查后重试',
      errTooLarge: '设置内容过大，无法保存',
      errWriteFailed: '保存失败，请稍后重试',
      errNetwork: '无法连接 DSH 设置接口',
      errUnknown: '发生未知错误',
    };

    var en = {
      nav: 'Lens',
      title: 'Lens settings',
      intro: 'Rules and authorization for the model when it uses Lens tools to control this computer. Changes apply immediately (from the next model step or tool call).',
      rulesTitle: 'Rules for the Agent',
      rulesHint: 'Injected into the model system prompt after saving. For example: confirm the active window first, which apps not to touch, what to report when done.',
      rulesPlaceholder: 'e.g. Ask me before touching any files; do not operate WeChat; state what you are about to do before each action.',
      authTitle: 'Lens tool authorization',
      authHint: 'How the model must get your consent before calling lens / lens_* tools (screen, mouse/keyboard, flow tools, etc.); the first two levels show a topmost prompt above all windows, so you do not need to switch back to DSH.',
      authAsk: 'Ask every call',
      authAskDesc: 'Before every Lens tool call, a topmost notification appears above all windows with Allow / Deny buttons; denying skips that call.',
      authSession: 'Ask once per session',
      authSessionDesc: 'On the first Lens tool call in each session, a topmost prompt asks whether to allow Lens tools for the rest of that session; once allowed, later calls in that session do not ask. New sessions and restarts ask again.',
      authAllow: 'Allow directly',
      authAllowDesc: 'The model may call Lens tools without asking (default, no prompt).',
      typingTitle: 'Typing style',
      typingHint: 'Default pace when the model types text (type) through Lens; an explicit pace / cps in a call still takes precedence.',
      typingGradual: 'Type gradually',
      typingGradualDesc: 'Character-by-character (swift; default, stable).',
      typingInstant: 'Insert all at once',
      typingInstantDesc: 'Paste the whole text in one burst (turbo; fastest, may drop characters on long text or slow apps).',
      voiceMuteTitle: 'Mute other apps while talking',
      voiceMuteHint: 'While recording via the talk hotkey, temporarily mutes other apps that are playing sound (Douyin, browser, music, etc.) and restores them when recording stops or is cancelled. Lens prompt beeps are not affected. Windows only.',
      voiceMuteOn: 'Mute other apps while recording',
      voiceMuteOnDesc: 'Temporarily mutes other apps that are playing sound while you speak, and restores them right after (default, recommended).',
      voiceMuteOff: 'Let other apps keep playing',
      voiceMuteOffDesc: 'Other apps keep playing while you talk and may mix with your voice.',
      voiceAria: 'Send voice to this chat',
      voiceClickHint: 'Send voice to this chat: click = next voice message; double-click within 2s = lock all voice messages to it',
      voiceOnce: 'Next voice message goes to this chat',
      voiceOnceHint: 'Next voice message goes to this chat; click again to cancel, double-click within 2s to lock',
      voiceLocked: 'Voice messages locked to this chat',
      voiceLockedHint: 'All following voice messages go to this chat; click to cancel the lock',
      voiceBadgeOnce: 'Next',
      voiceBadgeOnceTitle: 'Next voice message goes to this chat',
      voiceBadgeLocked: 'Locked',
      voiceBadgeLockedTitle: 'Voice messages locked to this chat (click the mic button on this chat row to cancel)',
      save: 'Save',
      saving: 'Saving…',
      discard: 'Discard changes',
      unsavedNote: 'Unsaved changes',
      savedNote: 'Saved — applies immediately',
      loading: 'Loading settings…',
      retry: 'Retry',
      loadFailed: 'Failed to load settings',
      errForbidden: 'Not permitted (only the local owner can change Lens settings)',
      errBadRequest: 'Invalid settings value; please check and retry',
      errTooLarge: 'Settings content is too large to save',
      errWriteFailed: 'Failed to save; please try again',
      errNetwork: 'Cannot reach the DSH settings endpoint',
      errUnknown: 'Unexpected error',
    };

    var CSS = [
      '.lens-set-root { display: flex; flex-direction: column; gap: 20px; max-width: 720px; padding-top: 4px; color: var(--dsw-alias-label-primary); }',
      '.lens-set-head { display: flex; flex-direction: column; gap: 6px; }',
      '.lens-set-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '.lens-set-intro { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); }',
      '.lens-set-muted { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); }',
      '.lens-set-card { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke); background: var(--dsw-alias-settings-card-fill); border-radius: var(--dsw-radius-xl); }',
      '.lens-set-card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }',
      '.lens-set-label { margin: 0; font-size: 14px; line-height: 22px; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '.lens-set-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }',
      '.lens-set-count { flex: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '.lens-set-textarea { box-sizing: border-box; width: 100%; min-height: 150px; resize: vertical; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 14px; line-height: 22px; outline: none; }',
      '.lens-set-textarea::placeholder { color: var(--dsw-alias-label-tertiary); }',
      '.lens-set-textarea:focus { border-color: var(--dsw-alias-state-success-primary); }',
      '.lens-set-options { display: flex; flex-direction: column; gap: 8px; }',
      '.lens-set-option { box-sizing: border-box; display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: transparent; cursor: pointer; }',
      '.lens-set-option:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.lens-set-option-active { border-color: var(--dsw-alias-state-success-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.lens-set-radio { flex: none; margin: 4px 0 0; accent-color: var(--dsw-alias-state-success-primary); cursor: pointer; }',
      '.lens-set-option-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
      '.lens-set-option-title { font-size: 14px; line-height: 22px; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '.lens-set-option-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }',
      '.lens-set-footer { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }',
      '.lens-set-btn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; height: 36px; padding: 0 14px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; cursor: pointer; }',
      '.lens-set-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }',
      '.lens-set-btn:disabled { opacity: 0.5; cursor: default; }',
      '.lens-set-btn-primary { border: none; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }',
      '.lens-set-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }',
      '.lens-set-notice { font-size: 12px; line-height: 18px; }',
      '.lens-set-notice-muted { color: var(--dsw-alias-label-tertiary); }',
      '.lens-set-notice-ok { color: var(--dsw-alias-state-success-primary); }',
      '.lens-set-notice-error { color: var(--dsw-alias-state-error-primary); }',
      '.lens-set-error-card { align-items: flex-start; }',
      '.lens-set-error { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-state-error-primary); }',
      '.lens-voice-btn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; flex: none; width: 24px; height: 24px; margin: -4px; padding: 0; border: none; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }',
      '.lens-voice-btn:hover { color: var(--dsw-alias-label-primary); }',
      '.lens-voice-btn:focus-visible { outline-offset: -2px; }',
      '.lens-voice-btn svg { width: 14px; height: 14px; }',
      '.lens-voice-btn-once { color: var(--dsw-alias-state-business-primary); }',
      '.lens-voice-btn-once:hover { color: var(--dsw-alias-state-business-primary); }',
      '.lens-voice-btn-locked { color: var(--dsw-alias-state-success-primary); }',
      '.lens-voice-btn-locked:hover { color: var(--dsw-alias-state-success-primary); }',
      '.lens-voice-badge { display: inline-flex; align-items: center; flex: none; height: 16px; padding: 0 5px; border-radius: 999px; font-size: 10px; line-height: 16px; font-weight: 500; white-space: nowrap; }',
      '.lens-voice-badge-once { color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.lens-voice-badge-locked { color: var(--dsw-alias-label-primary-foreground); background: var(--dsw-alias-state-success-primary); }',
    ].join('\n');

    function ensureStyle() {
      if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') {
        return function () {};
      }
      var existing = typeof document.getElementById === 'function' ? document.getElementById(STYLE_ID) : null;
      if (existing) return function () {};
      var el = document.createElement('style');
      el.id = STYLE_ID;
      el.textContent = CSS;
      document.head.appendChild(el);
      return function () {
        try {
          if (el.parentNode) el.parentNode.removeChild(el);
        } catch (error) {
          // 样式清理失败不影响页面卸载
        }
      };
    }

    async function requestJson(method, body, route) {
      var url = route || SETTINGS_ROUTE;
      if (typeof fetch !== 'function') {
        return { ok: false, error: { code: 'network', message: 'fetch unavailable' } };
      }
      var response;
      try {
        response = await fetch(url, {
          method: method,
          credentials: 'same-origin',
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (error) {
        return { ok: false, error: { code: 'network', message: String((error && error.message) || error) } };
      }
      var data = null;
      try {
        data = await response.json();
      } catch (error) {
        data = null;
      }
      if (data && typeof data === 'object' && typeof data.ok === 'boolean') return data;
      return {
        ok: false,
        error: {
          code: response.status === 403 ? 'forbidden' : 'bad_response',
          message: 'unexpected response (' + response.status + ')',
        },
      };
    }

    var lensApi = {
      load: function () { return requestJson('GET'); },
      save: function (settings) { return requestJson('POST', settings); },
    };

    /* ------------------------------------------------------------------ */
    /* 语音目标（会话行麦克风按钮 / 角标）：GET/POST /lens/voice-target     */
    /* ------------------------------------------------------------------ */

    var voiceState = {
      loaded: false,
      available: false,
      mode: 'none',
      sessionId: null,
      title: '',
      doubleClickMs: 2000,
    };
    var voiceSubs = [];
    var voicePollTimer = null;
    var voiceTapChain = Promise.resolve();
    var voiceListening = false;

    function updateVoice(patch) {
      var next = {
        loaded: patch.loaded !== undefined ? patch.loaded : voiceState.loaded,
        available: patch.available !== undefined ? patch.available : voiceState.available,
        mode: patch.mode !== undefined ? patch.mode : voiceState.mode,
        sessionId: patch.sessionId !== undefined ? patch.sessionId : voiceState.sessionId,
        title: patch.title !== undefined ? patch.title : voiceState.title,
        doubleClickMs: patch.doubleClickMs !== undefined ? patch.doubleClickMs : voiceState.doubleClickMs,
      };
      if (next.loaded === voiceState.loaded
        && next.available === voiceState.available
        && next.mode === voiceState.mode
        && next.sessionId === voiceState.sessionId
        && next.title === voiceState.title
        && next.doubleClickMs === voiceState.doubleClickMs) return;
      voiceState = next;
      var list = voiceSubs.slice();
      for (var i = 0; i < list.length; i += 1) {
        try {
          list[i]();
        } catch (error) {
          // 单个行订阅者失败不影响其它行
        }
      }
    }

    function applyVoiceResponse(res) {
      var target = res && res.target && typeof res.target === 'object' ? res.target : {};
      var mode = target.mode === 'once' || target.mode === 'locked' ? target.mode : 'none';
      var sessionId = mode !== 'none' && typeof target.sessionId === 'string' && target.sessionId ? target.sessionId : null;
      if (mode === 'none' || !sessionId) {
        mode = 'none';
        sessionId = null;
      }
      updateVoice({
        loaded: true,
        available: res && res.available === true,
        mode: mode,
        sessionId: sessionId,
        title: mode === 'none' ? '' : (typeof target.title === 'string' ? target.title : ''),
        doubleClickMs: res && Number(res.doubleClickMs) > 0 ? Number(res.doubleClickMs) : voiceState.doubleClickMs,
      });
    }

    function voiceRefresh() {
      if (typeof fetch !== 'function') return Promise.resolve(voiceState);
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return Promise.resolve(voiceState);
      return Promise.resolve(requestJson('GET', undefined, VOICE_TARGET_ROUTE)).then(function (res) {
        if (res && res.ok === true) {
          applyVoiceResponse(res);
        } else if (res && res.error && res.error.code === 'unavailable') {
          updateVoice({ loaded: true, available: false, mode: 'none', sessionId: null, title: '' });
        }
        return voiceState;
      });
    }

    function voiceCanPoll() {
      return typeof fetch === 'function'
        && typeof document !== 'undefined'
        && typeof window !== 'undefined'
        && typeof window.setInterval === 'function';
    }

    function onVoiceWindowFocus() {
      void voiceRefresh();
    }

    function onVoiceVisibility() {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') void voiceRefresh();
    }

    function startVoicePolling() {
      if (voicePollTimer !== null || !voiceCanPoll()) return;
      voicePollTimer = window.setInterval(function () { void voiceRefresh(); }, 1500);
      if (!voiceListening) {
        voiceListening = true;
        if (typeof window.addEventListener === 'function') window.addEventListener('focus', onVoiceWindowFocus);
        if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVoiceVisibility);
      }
      void voiceRefresh();
    }

    function stopVoicePolling() {
      if (voicePollTimer !== null) {
        try {
          window.clearInterval(voicePollTimer);
        } catch (error) {
          // 清理失败不影响页面
        }
        voicePollTimer = null;
      }
      if (voiceListening) {
        voiceListening = false;
        try {
          if (typeof window.removeEventListener === 'function') window.removeEventListener('focus', onVoiceWindowFocus);
          if (typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVoiceVisibility);
        } catch (error) {
          // 清理失败不影响页面
        }
      }
    }

    function voiceSubscribe(listener) {
      voiceSubs.push(listener);
      if (voiceSubs.length === 1) startVoicePolling();
      return function () {
        var index = voiceSubs.indexOf(listener);
        if (index >= 0) voiceSubs.splice(index, 1);
        if (voiceSubs.length === 0) stopVoicePolling();
      };
    }

    function voiceTap(sessionId, title) {
      var payload = { action: 'click', sessionId: sessionId, title: typeof title === 'string' ? title : '' };
      voiceTapChain = voiceTapChain.then(function () {
        return requestJson('POST', payload, VOICE_TARGET_ROUTE);
      }).then(function (res) {
        if (res && res.ok === true) {
          applyVoiceResponse(res);
        } else if (res && res.error && res.error.code === 'unavailable') {
          updateVoice({ loaded: true, available: false, mode: 'none', sessionId: null, title: '' });
        }
        return res;
      }, function () {
        return null;
      });
      return voiceTapChain;
    }

    function useVoiceState() {
      var pair = useState(function () { return voiceState; });
      var state = pair[0];
      var setState = pair[1];
      useEffect(function () {
        var alive = true;
        var unsubscribe = voiceSubscribe(function () {
          if (alive) setState(voiceState);
        });
        if (alive) setState(voiceState);
        return function () {
          alive = false;
          unsubscribe();
        };
      }, []);
      return state;
    }

    function MicIcon() {
      return h(
        'svg',
        { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
        h('path', {
          d: 'M8 2.1a2 2 0 0 0-2 2v3a2 2 0 0 0 4 0v-3a2 2 0 0 0-2-2Z',
          stroke: 'currentColor',
          strokeWidth: 1.3,
        }),
        h('path', {
          d: 'M4.2 7a3.8 3.8 0 0 0 7.6 0M8 10.8v2.4M6 13.2h4',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    function VoiceTargetButton(props) {
      var t = props.t;
      var sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      var displayTitle = typeof props.displayTitle === 'string' ? props.displayTitle : '';
      var state = useVoiceState();
      if (!state.loaded || !state.available || !sessionId) return null;
      var active = state.mode !== 'none' && state.sessionId === sessionId;
      var locked = active && state.mode === 'locked';
      var once = active && state.mode === 'once';
      var hint = locked ? t('voiceLockedHint') : (once ? t('voiceOnceHint') : t('voiceClickHint'));
      var label = locked ? t('voiceLocked') : (once ? t('voiceOnce') : t('voiceAria'));
      var className = 'lens-voice-btn' + (locked ? ' lens-voice-btn-locked' : (once ? ' lens-voice-btn-once' : ''));
      return h('button', {
        type: 'button',
        className: className,
        'aria-label': label,
        'aria-pressed': active ? 'true' : 'false',
        title: hint,
        onClick: function (event) {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
          void voiceTap(sessionId, displayTitle);
        },
      }, h(MicIcon));
    }

    function VoiceTargetBadge(props) {
      var t = props.t;
      var sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      var state = useVoiceState();
      if (!state.loaded || !state.available || !sessionId) return null;
      if (state.mode === 'none' || state.sessionId !== sessionId) return null;
      var locked = state.mode === 'locked';
      return h('span', {
        className: 'lens-voice-badge ' + (locked ? 'lens-voice-badge-locked' : 'lens-voice-badge-once'),
        title: locked ? t('voiceBadgeLockedTitle') : t('voiceBadgeOnceTitle'),
      }, t(locked ? 'voiceBadgeLocked' : 'voiceBadgeOnce'));
    }

    function cloneSettings(value) {
      var s = value && typeof value === 'object' ? value : {};
      return {
        rules: typeof s.rules === 'string' ? s.rules : '',
        toolAuth: s.toolAuth === 'ask' ? 'ask' : (s.toolAuth === 'session' ? 'session' : 'allow'),
        typingMode: s.typingMode === 'instant' ? 'instant' : 'gradual',
        voiceMuteOthers: s.voiceMuteOthers !== false,
      };
    }

    function errorText(t, error) {
      var code = error && error.code;
      if (code === 'forbidden') return t('errForbidden');
      if (code === 'bad_request') return t('errBadRequest');
      if (code === 'payload_too_large') return t('errTooLarge');
      if (code === 'write_failed') return t('errWriteFailed');
      if (code === 'network') return t('errNetwork');
      if (error && error.message) return String(error.message);
      return t('errUnknown');
    }

    function RadioOption(props) {
      var selected = props.checked === true;
      return h(
        'label',
        { className: 'lens-set-option' + (selected ? ' lens-set-option-active' : '') },
        h('input', {
          type: 'radio',
          className: 'lens-set-radio',
          name: props.name,
          value: props.value,
          checked: selected,
          onChange: function () { props.onPick(props.value); },
        }),
        h(
          'span',
          { className: 'lens-set-option-body' },
          h('span', { className: 'lens-set-option-title' }, props.title),
          h('span', { className: 'lens-set-option-desc' }, props.desc),
        ),
      );
    }

    function LensSettingsSection(props) {
      var t = props.t;
      var api = props.api;
      var phaseState = useState('loading');
      var phase = phaseState[0];
      var setPhase = phaseState[1];
      var draftState = useState(null);
      var draft = draftState[0];
      var setDraft = draftState[1];
      var savedState = useState(null);
      var saved = savedState[0];
      var setSaved = savedState[1];
      var maxState = useState(20000);
      var maxRules = maxState[0];
      var setMaxRules = maxState[1];
      var savingState = useState(false);
      var saving = savingState[0];
      var setSaving = savingState[1];
      var noticeState = useState(null);
      var notice = noticeState[0];
      var setNotice = noticeState[1];
      var seqRef = useRef(0);
      var aliveRef = useRef(true);

      useEffect(function () {
        aliveRef.current = true;
        return function () {
          aliveRef.current = false;
        };
      }, []);

      var load = useCallback(function () {
        var seq = seqRef.current + 1;
        seqRef.current = seq;
        setPhase('loading');
        setNotice(null);
        Promise.resolve(api.load()).then(function (res) {
          if (!aliveRef.current || seq !== seqRef.current) return;
          if (res && res.ok === true && res.settings) {
            var next = cloneSettings(res.settings);
            setDraft(next);
            setSaved(next);
            var lim = res.limits && Number(res.limits.maxRulesChars);
            if (Number.isFinite(lim) && lim > 0) setMaxRules(Math.floor(lim));
            setPhase('ready');
          } else {
            setPhase('error');
            setNotice({ kind: 'error', text: errorText(t, res && res.error) });
          }
        }).catch(function (error) {
          if (!aliveRef.current || seq !== seqRef.current) return;
          setPhase('error');
          setNotice({
            kind: 'error',
            text: errorText(t, { code: 'network', message: String((error && error.message) || error) }),
          });
        });
      }, [api, t]);

      useEffect(function () {
        load();
      }, [load]);

      var editDraft = useCallback(function (patch) {
        setDraft(function (prev) {
          if (!prev) return prev;
          return Object.assign({}, prev, patch);
        });
        setNotice(null);
      }, []);

      var onSave = useCallback(function () {
        if (!draft || saving) return;
        setSaving(true);
        setNotice(null);
        var payload = { rules: draft.rules, toolAuth: draft.toolAuth, typingMode: draft.typingMode, voiceMuteOthers: draft.voiceMuteOthers };
        Promise.resolve(api.save(payload)).then(function (res) {
          if (!aliveRef.current) return;
          setSaving(false);
          if (res && res.ok === true && res.settings) {
            var next = cloneSettings(res.settings);
            setDraft(next);
            setSaved(next);
            setNotice({ kind: 'ok', text: t('savedNote') });
          } else {
            setNotice({ kind: 'error', text: errorText(t, res && res.error) });
          }
        }).catch(function (error) {
          if (!aliveRef.current) return;
          setSaving(false);
          setNotice({
            kind: 'error',
            text: errorText(t, { code: 'network', message: String((error && error.message) || error) }),
          });
        });
      }, [api, draft, saving, t]);

      var onDiscard = useCallback(function () {
        if (!saved) return;
        setDraft(cloneSettings(saved));
        setNotice(null);
      }, [saved]);

      if (phase === 'loading' && !draft) {
        return h(
          'section',
          { className: 'lens-set-root', 'aria-label': t('title') },
          h('h2', { className: 'lens-set-title' }, t('title')),
          h('p', { className: 'lens-set-muted' }, t('loading')),
        );
      }

      if (!draft) {
        return h(
          'section',
          { className: 'lens-set-root', 'aria-label': t('title') },
          h('h2', { className: 'lens-set-title' }, t('title')),
          h(
            'div',
            { className: 'lens-set-card lens-set-error-card' },
            h('p', { className: 'lens-set-error' }, (notice && notice.text) || t('loadFailed')),
            h('button', { type: 'button', className: 'lens-set-btn', onClick: load }, t('retry')),
          ),
        );
      }

      var dirty = Boolean(saved) && (
        draft.rules !== saved.rules
        || draft.toolAuth !== saved.toolAuth
        || draft.typingMode !== saved.typingMode
        || draft.voiceMuteOthers !== saved.voiceMuteOthers
      );
      var statusText = notice ? notice.text : (dirty ? t('unsavedNote') : '');
      var statusClass = 'lens-set-notice ' + (notice
        ? (notice.kind === 'error' ? 'lens-set-notice-error' : 'lens-set-notice-ok')
        : 'lens-set-notice-muted');

      return h(
        'section',
        { className: 'lens-set-root', 'aria-label': t('title') },
        h(
          'div',
          { className: 'lens-set-head' },
          h('h2', { className: 'lens-set-title' }, t('title')),
          h('p', { className: 'lens-set-intro' }, t('intro')),
        ),
        h(
          'div',
          { className: 'lens-set-card' },
          h(
            'div',
            { className: 'lens-set-card-head' },
            h(
              'div',
              null,
              h('h3', { className: 'lens-set-label' }, t('rulesTitle')),
              h('p', { className: 'lens-set-hint' }, t('rulesHint')),
            ),
            h('span', { className: 'lens-set-count' }, String(draft.rules.length) + ' / ' + String(maxRules)),
          ),
          h('textarea', {
            className: 'lens-set-textarea',
            value: draft.rules,
            maxLength: maxRules,
            rows: 8,
            spellCheck: false,
            autoComplete: 'off',
            placeholder: t('rulesPlaceholder'),
            'aria-label': t('rulesTitle'),
            onChange: function (event) { editDraft({ rules: event.target.value }); },
          }),
        ),
        h(
          'div',
          { className: 'lens-set-card' },
          h('h3', { className: 'lens-set-label' }, t('authTitle')),
          h('p', { className: 'lens-set-hint' }, t('authHint')),
          h(
            'div',
            { className: 'lens-set-options', role: 'radiogroup', 'aria-label': t('authTitle') },
            h(RadioOption, {
              name: 'lens-set-tool-auth',
              value: 'ask',
              checked: draft.toolAuth === 'ask',
              onPick: function (value) { editDraft({ toolAuth: value }); },
              title: t('authAsk'),
              desc: t('authAskDesc'),
            }),
            h(RadioOption, {
              name: 'lens-set-tool-auth',
              value: 'session',
              checked: draft.toolAuth === 'session',
              onPick: function (value) { editDraft({ toolAuth: value }); },
              title: t('authSession'),
              desc: t('authSessionDesc'),
            }),
            h(RadioOption, {
              name: 'lens-set-tool-auth',
              value: 'allow',
              checked: draft.toolAuth === 'allow',
              onPick: function (value) { editDraft({ toolAuth: value }); },
              title: t('authAllow'),
              desc: t('authAllowDesc'),
            }),
          ),
        ),
        h(
          'div',
          { className: 'lens-set-card' },
          h('h3', { className: 'lens-set-label' }, t('typingTitle')),
          h('p', { className: 'lens-set-hint' }, t('typingHint')),
          h(
            'div',
            { className: 'lens-set-options', role: 'radiogroup', 'aria-label': t('typingTitle') },
            h(RadioOption, {
              name: 'lens-set-typing-mode',
              value: 'gradual',
              checked: draft.typingMode === 'gradual',
              onPick: function (value) { editDraft({ typingMode: value }); },
              title: t('typingGradual'),
              desc: t('typingGradualDesc'),
            }),
            h(RadioOption, {
              name: 'lens-set-typing-mode',
              value: 'instant',
              checked: draft.typingMode === 'instant',
              onPick: function (value) { editDraft({ typingMode: value }); },
              title: t('typingInstant'),
              desc: t('typingInstantDesc'),
            }),
          ),
        ),
        h(
          'div',
          { className: 'lens-set-card' },
          h('h3', { className: 'lens-set-label' }, t('voiceMuteTitle')),
          h('p', { className: 'lens-set-hint' }, t('voiceMuteHint')),
          h(
            'div',
            { className: 'lens-set-options', role: 'radiogroup', 'aria-label': t('voiceMuteTitle') },
            h(RadioOption, {
              name: 'lens-set-voice-mute',
              value: 'on',
              checked: draft.voiceMuteOthers === true,
              onPick: function () { editDraft({ voiceMuteOthers: true }); },
              title: t('voiceMuteOn'),
              desc: t('voiceMuteOnDesc'),
            }),
            h(RadioOption, {
              name: 'lens-set-voice-mute',
              value: 'off',
              checked: draft.voiceMuteOthers === false,
              onPick: function () { editDraft({ voiceMuteOthers: false }); },
              title: t('voiceMuteOff'),
              desc: t('voiceMuteOffDesc'),
            }),
          ),
        ),
        h(
          'div',
          { className: 'lens-set-footer' },
          h(
            'button',
            {
              type: 'button',
              className: 'lens-set-btn lens-set-btn-primary',
              disabled: !dirty || saving === true,
              onClick: onSave,
            },
            saving === true ? t('saving') : t('save'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'lens-set-btn',
              disabled: !dirty || saving === true,
              onClick: onDiscard,
            },
            t('discard'),
          ),
          statusText
            ? h(
              'span',
              {
                className: statusClass,
                role: notice && notice.kind === 'error' ? 'alert' : 'status',
              },
              statusText,
            )
            : null,
        ),
      );
    }

    var inject = ['slots', 'locale'];

    function apply(ctx) {
      ctx.effect(function () { return ensureStyle(); }, 'dsh-lens-settings: style');
      ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }); }, 'dsh-lens-settings: dictionaries');
      var t = ctx.locale.bind(NS);
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section',
          id: 'cu-lens',
          order: 60,
          label: function () { return t('nav'); },
          inject: function () { return { t: t, api: lensApi }; },
        }, LensSettingsSection);
      });
      ctx.slots.inject('sidebar.workspaces.session.row.action', function () {
        return ctx.slots.register({
          name: 'sidebar.workspaces.session.row.action',
          id: 'cu-lens-voice-target',
          order: 300,
          inject: function () { return { t: t }; },
        }, VoiceTargetButton);
      });
      ctx.slots.inject('sidebar.session.row.trailing', function () {
        return ctx.slots.register({
          name: 'sidebar.session.row.trailing',
          id: 'cu-lens-voice-target',
          order: 50,
          inject: function () { return { t: t }; },
        }, VoiceTargetBadge);
      });
    }

    exports.NS = NS;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
