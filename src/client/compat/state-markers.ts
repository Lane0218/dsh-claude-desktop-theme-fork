import type { Disposer } from '../contracts/ports.ts';
import { frameScheduler } from './frame.ts';
import { hostSelectors } from './host-dom.ts';

/**
 * Structural state markers for the Composer area.
 *
 * Chromium evaluates a `:has()` selector during every style recalculation that
 * touches the subject's subtree, and an unmatched `:has()` walks the whole
 * subtree to prove the miss. Typing re-renders the Composer on every keystroke,
 * so the theme's `:has()` questions were answered inside every recalculation:
 * measured at 15–35× the host's own style-recalculation cost, and worse the more
 * DOM was on screen (an open Files pane tripled it).
 *
 * This module answers those questions once per settle instead. The result is
 * written as a `data-ccd-*` attribute on the element that owns the decision and
 * the stylesheet selects on the attribute, so recalculation matches a plain
 * attribute rather than searching a subtree.
 *
 * Cost is bounded by construction: one document query per rule, debounced into a
 * single frame pass, with writes skipped when the answer did not change.
 */

/** One structural fact the sheet used to ask for with `:has()`. */
interface Marker {
  /** Subjects whose attribute carries the answer. */
  readonly subject: string;
  /** The presence this fact is about. */
  readonly probe: string;
  readonly attribute: string;
  /** Written value; absent writes a bare attribute. */
  readonly value?: string;
  /** Require a direct child instead of any descendant. */
  readonly direct?: boolean;
  /** Require the next element sibling instead of a descendant. */
  readonly next?: boolean;
  /** The attribute is set when the presence is *absent*. */
  readonly negate?: boolean;
}

const ACTIVITY_BUTTON = '[data-slot="conversation.input.activity"] button';

/** Build the rule table against one build's resolved class names. */
function markersFor(document: Document): readonly Marker[] {
  const host = hostSelectors(document);
  const card = host.composerCardClass;
  const primary = host.composerPrimary;
  return [
    /* The attachment rail shares one painted surface with the editor. */
    { subject: card, probe: host.composerAttachmentRail, attribute: 'data-ccd-has-rail' },
    { subject: host.composerAttachmentRail, probe: host.composerAttachmentThumbnail, attribute: 'data-ccd-has-image' },
    /* The stop control keeps its rect artwork; the arrow variant is the one this
       fork hides, and the row gains a second seat while both are shown. */
    { subject: primary, probe: 'rect', attribute: 'data-ccd-icon', value: 'rect' },
    { subject: primary, probe: primary, attribute: 'data-ccd-pair', value: 'leader', next: true },
    { subject: card, probe: `${primary} + ${primary}`, attribute: 'data-ccd-send-pair' },
    /* Voice capture, and the activity seat's own controls. */
    { subject: card, probe: '[data-voice-activity]', attribute: 'data-ccd-voice-any' },
    { subject: card, probe: '[data-voice-activity="recording"]', attribute: 'data-ccd-voice-recording' },
    { subject: card, probe: '[data-voice-activity="feedback"]', attribute: 'data-ccd-voice-feedback' },
    { subject: card, probe: ACTIVITY_BUTTON, attribute: 'data-ccd-has-activity' },
    { subject: host.composerActivity, probe: ACTIVITY_BUTTON, attribute: 'data-ccd-has-activity' },
    { subject: host.composerActivity, probe: ACTIVITY_BUTTON, attribute: 'data-ccd-empty-activity', negate: true },
    { subject: host.composerActivityExpanded, probe: '[data-voice-activity]', attribute: 'data-ccd-voice-any' },
    { subject: '[data-voice-activity]', probe: '[data-ccd-voice-waveform]', attribute: 'data-ccd-has-waveform', direct: true },
    /* The context ring sits in the status dock; the trailing cluster expands. */
    { subject: host.composerDock, probe: host.contextMeterTrigger, attribute: 'data-ccd-has-ring' },
    { subject: host.composerRoot, probe: '[class*="_trailingActive"]', attribute: 'data-ccd-trailing-active' },
    /* Hero: the workspace chip row, an open trigger menu, the picker chevron. */
    { subject: host.composerHero, probe: host.heroWorkspaceRow, attribute: 'data-ccd-hero-workspace' },
    { subject: host.composerHero, probe: '[data-trigger-menu]', attribute: 'data-ccd-menu-open' },
    { subject: `${host.heroWorkspaceRow} button[aria-haspopup="menu"] > svg`, probe: 'path[d^="M4 6L7.29289"]', attribute: 'data-ccd-picker-icon' },
    /* The permission trigger owns an icon seat only in some modes. */
    { subject: host.permissionSelectTrigger, probe: '[class*="_triggerIcon"]', attribute: 'data-ccd-has-trigger-icon' },
    /* The conversation column reserves its width handle as a direct child. */
    { subject: host.conversationBody, probe: '[data-width-handle]', attribute: 'data-ccd-width-handle', direct: true },
    { subject: '[data-conversation-content]', probe: '[data-width-handle]', attribute: 'data-ccd-width-handle', direct: true },
    /* Header chrome the plugin itself inserts. */
    { subject: host.conversationHeader, probe: '[data-ccd-session-title]', attribute: 'data-ccd-session-title' },
    { subject: host.headerCorner, probe: '.ccd-blank-header-actions', attribute: 'data-ccd-blank-actions' },
    /* A model menu row keeps room for its pin. */
    { subject: '.ccd-model-row', probe: '.ccd-model-pin', attribute: 'data-ccd-has-pin' },
    /* Hero ripples sit directly inside the conversation root. */
    { subject: host.conversationRoot, probe: '.ccd-hero-ripples', attribute: 'data-ccd-ripples', direct: true },
  ];
}

/** Document-level facts: one query each, never a per-subject scan. */
const ROOT_RULES: ReadonlyArray<{ readonly attribute: string; readonly probe: string; readonly value?: string }> = [
  /* A Session is open: the conversation header takes its session layout. */
  { attribute: 'data-ccd-has-session', probe: '[data-conversation-session]' },
  /* The blank session is the hero page, which the sidebar marks as current. */
  { attribute: 'data-ccd-phase', probe: '.ST7X_W_root[data-phase="hero"]', value: 'hero' },
  /* The navigation history group is mounted (desktop hosts only). */
  { attribute: 'data-ccd-nav-history', probe: '[data-ccd-navigation-history]' },
  /* An outgoing or steering echo is on screen: the pet steps aside. */
  { attribute: 'data-ccd-hero-echo', probe: '[data-submission-echo], [data-pending-steering]' },
  /* The sidebar's track is collapsed to zero width. */
  { attribute: 'data-ccd-sidebar-collapsed', probe: '[data-sidebar-collapsed]' },
];

/** Publish the structural facts the Composer sheet selects on. */
export function mountStateMarkers(document: Document, report: (error: unknown) => void): Disposer {
  let released = false;
  const rules = markersFor(document);
  const frames = frameScheduler(() => {
    if (released) return;
    try { pass(); } catch (error) { report(error); }
  }, document.defaultView);

  const write = (node: Element, attribute: string, value: string | null) => {
    if (value === null) {
      if (node.hasAttribute(attribute)) node.removeAttribute(attribute);
    } else if (node.getAttribute(attribute) !== value) {
      node.setAttribute(attribute, value);
    }
  };

  function pass(): void {
    for (const rule of rules) {
      for (const subject of document.querySelectorAll<HTMLElement>(rule.subject)) {
        let present: boolean;
        if (rule.next) present = subject.nextElementSibling?.matches(rule.probe) === true;
        else if (rule.direct) present = [...subject.children].some(child => child.matches(rule.probe));
        else present = subject.querySelector(rule.probe) !== null;
        write(subject, rule.attribute, (rule.negate ? !present : present) ? (rule.value ?? '') : null);
      }
    }
    const root = document.documentElement;
    for (const rule of ROOT_RULES) {
      write(root, rule.attribute, document.querySelector(rule.probe) === null ? null : (rule.value ?? ''));
    }
  }

  /* One pass per settle: typing and streaming both move these facts, but neither
     needs the answer inside its own frame. A 120ms debounce keeps the pass off
     the keystroke path while still landing between characters. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; frames.schedule(); }, 120);
  };
  const observer = new MutationObserver(() => { if (!released) schedule(); });
  try {
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    pass();
  } catch (error) {
    report(error);
  }

  return () => {
    released = true;
    if (timer !== undefined) clearTimeout(timer);
    frames.cancel();
    observer.disconnect();
    for (const rule of rules) {
      for (const node of document.querySelectorAll<HTMLElement>(rule.subject)) node.removeAttribute(rule.attribute);
    }
    for (const rule of ROOT_RULES) document.documentElement.removeAttribute(rule.attribute);
  };
}
