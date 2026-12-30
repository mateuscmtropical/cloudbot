import { CdpConnection, CdpError } from './CdpConnection.ts';
import type { CdpSocketFactory } from './CdpConnection.ts';
import { evaluateInPage } from './evaluateInPage.ts';
import { cursorSteps, pressHoldMs } from './humanCursor.ts';
import type { CursorPoint } from './humanCursor.ts';
import { holdDesktopIfAny } from './OnDemandDesktop.ts';
import type { DesktopHold } from './OnDemandDesktop.ts';
import { pageActiveElement } from './page/pageActiveElement.ts';
import { pageClickFocus } from './page/pageClickFocus.ts';
import { pageClickableElements } from './page/pageClickableElements.ts';
import { pageDescribeElements } from './page/pageDescribeElements.ts';
import { pageElementAtPoint } from './page/pageElementAtPoint.ts';
import { pageFocusCheck } from './page/pageFocusCheck.ts';
import { pageOrigin, pageUrl } from './page/pageLocation.ts';
import { pageReadyState } from './page/pageReadyState.ts';
import { pageSelectFocusedText } from './page/pageSelectFocusedText.ts';
import { pageSnapshot } from './page/pageSnapshot.ts';

interface BrowserControlOptions {
    // The DevTools HTTP address, such as http://127.0.0.1:9222. A function is asked on each action, so a browser
    // that starts later, or restarts on another port, is found. It returns undefined while no browser has a port.
    devtoolsUrl: string | (() => string | undefined);
    // Tests inject fakes here.
    fetchFunction?: typeof fetch;
    socketFactory?: CdpSocketFactory;
    sleep?: (delayMs: number) => Promise<void>;
    // Starts the bot's desktop when an action needs it, and holds it until the action ends. Only the desktop's browser has one.
    holdDesktop?: DesktopHold | undefined;
}

interface PageTarget {
    type?: string;
    webSocketDebuggerUrl?: string;
}

// An element the bot can click by its number. The number is Chromium's backend node id, so it stays the same
// across connections for as long as the element is on the page.
interface PageElement {
    ref: number;
    role: string;
    name: string;
}

// The text is the part of the page text that starts at textStart. textLength is the length of the whole page text.
interface PageText {
    title: string;
    url: string;
    text: string;
    textStart: number;
    textLength: number;
    elements: PageElement[];
}

// What a browser action hits: an element number, a point, or with neither the focused element.
interface BrowserTarget {
    element?: number | undefined;
    x?: number | undefined;
    y?: number | undefined;
}

interface ClickResult {
    // True when an input, a text area, a select or an editable element has the focus after the click.
    hasFocusedField: boolean;
}

interface KeyDefinition {
    code: string;
    keyCode: number;
    text?: string;
}

type BrowserKey = 'Enter' | 'Tab' | 'Escape' | 'Backspace' | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'PageUp' | 'PageDown';

const KEY_DEFINITIONS: Record<BrowserKey, KeyDefinition> = {
    Enter: { code: 'Enter', keyCode: 13, text: '\r' },
    Tab: { code: 'Tab', keyCode: 9 },
    Escape: { code: 'Escape', keyCode: 27 },
    Backspace: { code: 'Backspace', keyCode: 8 },
    ArrowUp: { code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { code: 'ArrowRight', keyCode: 39 },
    PageUp: { code: 'PageUp', keyCode: 33 },
    PageDown: { code: 'PageDown', keyCode: 34 },
};
const BROWSER_KEYS = Object.keys(KEY_DEFINITIONS) as BrowserKey[];
// docker/chromium-flags starts Chromium with this DevTools port, on localhost only.
const DESKTOP_DEVTOOLS_URL = 'http://127.0.0.1:9222';
const LOOPBACK_HOSTNAME = '127.0.0.1';
const NOT_RUNNING_MESSAGE = 'The browser is not running. Try again in a few seconds.';
const MAX_PAGE_TEXT_LENGTH = 20_000;
const LOAD_WAIT_MS = 15_000;
const DEVTOOLS_HTTP_TIMEOUT_MS = 5_000;
// Page.enable does not answer while a dialog is open, so a short wait tells the two apart.
const PAGE_ENABLE_TIMEOUT_MS = 3_000;
const MAX_DIALOG_TEXT_LENGTH = 300;
// The browser's proxy refuses private addresses, so a failed load may be one of them.
const PRIVATE_ADDRESS_HINT = 'If the address is private, the browser refuses it. Use browser_allow_host only when the owner asks.';
// Chromium reports a refusal by the gate with this code. The address is private, or nothing answered on it.
const GATE_REFUSED_ERROR = 'ERR_SOCKS_CONNECTION_FAILED';
const GATE_REFUSED_HINT = 'The browser refused this address because it is private or could not be reached. Ask the owner before using browser_allow_host.';
const DIALOG_BLOCKED_MESSAGE = 'The page is showing a dialog or does not answer. Use browser_open to load a page again.';
// A page that replaces itself while it loads destroys the context of the next evaluate. That is not a failure.
const CONTEXT_GONE_PATTERN = /context was destroyed|cannot find context|execution context/i;
const LOAD_POLL_MS = 250;
const CLICK_RETRY_DELAY_MS = 200;
const ISOLATED_WORLD_NAME = 'cloudbot-secret-check';
// Fields that are not password inputs but still take a secret. The last token of their autocomplete value says so,
// as in "billing cc-number".
const SECRET_AUTOCOMPLETE_VALUES = new Set(['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc']);
const MAX_LISTED_ELEMENTS = 300;
const MAX_ELEMENT_NAME_LENGTH = 100;
const ELEMENT_GONE_MESSAGE = 'That element is gone or hidden. Read the page again for new element numbers.';
// Elements that take a click or text. A focusable element counts too, such as a chat row with a tabindex.
const CLICKABLE_ROLES = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'row', 'gridcell', 'listitem', 'treeitem', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton'];
const CLICKABLE_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    '[tabindex]:not([tabindex="-1"])',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    ...CLICKABLE_ROLES.map(role => `[role="${role}"]`),
].join(',');
// A user name or a code in a plain field is not as risky as a password, but a search box or a checkbox is still refused.
const USERNAME_INPUT_TYPES = new Set(['text', 'email', 'tel']);
const CODE_INPUT_TYPES = new Set(['text', 'tel', 'number']);

type LoginField = 'username' | 'password' | 'totp';

// What the focused element must be for a value to go in. The tag, the input type and the last token of autocomplete.
interface FieldRule {
    isAllowed: (tag: string, type: string, autocomplete: string) => boolean;
    refusal: string;
}

function isSecretField(tag: string, type: string, autocomplete: string): boolean {
    return tag === 'INPUT' && (type === 'password' || SECRET_AUTOCOMPLETE_VALUES.has(autocomplete));
}

const SECRET_FIELD_RULE: FieldRule = {
    isAllowed: isSecretField,
    refusal: 'The focused field is not a password, one-time code or card field. Click that field first.',
};

const LOGIN_FIELD_RULES: Record<LoginField, FieldRule> = {
    username: {
        isAllowed: (tag, type) => tag === 'INPUT' && USERNAME_INPUT_TYPES.has(type),
        refusal: 'The focused field is not a user name or email field. Click that field first.',
    },
    password: {
        isAllowed: isSecretField,
        refusal: 'The focused field is not a password field. Click that field first.',
    },
    totp: {
        isAllowed: (tag, type, autocomplete) => isSecretField(tag, type, autocomplete) || (tag === 'INPUT' && CODE_INPUT_TYPES.has(type)),
        refusal: 'The focused field is not a one-time code field. Click that field first.',
    },
};

class BrowserError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BrowserError';
    }
}

function defaultSleep(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, delayMs);
    });
}

function readEvaluatedValue(result: unknown): unknown {
    if (typeof result !== 'object' || result === null) {
        return undefined;
    }

    const remoteObject: unknown = Reflect.get(result, 'result');

    if (typeof remoteObject !== 'object' || remoteObject === null) {
        return undefined;
    }

    return Reflect.get(remoteObject, 'value');
}

function readStringField(value: unknown, field: string): string {
    if (typeof value !== 'object' || value === null) {
        return '';
    }

    const fieldValue: unknown = Reflect.get(value, field);

    return typeof fieldValue === 'string' ? fieldValue : '';
}

interface WithPageOptions {
    // Only a navigation can get past a dialog that was already open.
    canRecoverFromDialog?: boolean;
}

async function createIsolatedContext(page: CdpConnection): Promise<number> {
    const tree = await page.call('Page.getFrameTree');
    const frameTree: unknown = typeof tree === 'object' && tree !== null ? Reflect.get(tree, 'frameTree') : undefined;
    const frame: unknown = typeof frameTree === 'object' && frameTree !== null ? Reflect.get(frameTree, 'frame') : undefined;
    const frameId = readStringField(frame, 'id');
    const world = await page.call('Page.createIsolatedWorld', { frameId, worldName: ISOLATED_WORLD_NAME });
    const contextId: unknown = typeof world === 'object' && world !== null ? Reflect.get(world, 'executionContextId') : undefined;

    if (frameId === '' || typeof contextId !== 'number') {
        throw new BrowserError('The page could not be checked. Try again.');
    }

    return contextId;
}

async function readReadyState(page: CdpConnection): Promise<unknown> {
    try {
        const result = await evaluateInPage(page, pageReadyState, [], { returnByValue: true });

        return readEvaluatedValue(result);
    } catch (error: unknown) {
        if (error instanceof CdpError && CONTEXT_GONE_PATTERN.test(error.message)) {
            return 'loading';
        }

        throw error;
    }
}

// Only web pages. file:, chrome: and javascript: URLs could read the bot's files or the browser's settings pages.
function parseWebUrl(rawUrl: string): string {
    let parsedUrl: URL;

    try {
        parsedUrl = new URL(rawUrl);
    } catch {
        throw new BrowserError('That is not a valid URL. Use a full address that starts with https:// or http://.');
    }

    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new BrowserError('Only http and https addresses can be opened.');
    }

    return parsedUrl.href;
}

function readObject(value: unknown, field: string): unknown {
    return typeof value === 'object' && value !== null ? Reflect.get(value, field) : undefined;
}

// The id of the remote object an evaluate or a resolve returned. Empty for null, such as no element under a point.
function readObjectId(result: unknown, field: string): string {
    const remoteObject = readObject(result, field);

    return readStringField(remoteObject, 'objectId');
}

function readBackendNodeId(value: unknown): number | undefined {
    const id = readObject(value, 'backendNodeId');

    return typeof id === 'number' ? id : undefined;
}

function cleanName(name: string): string {
    const singleLine = name.replace(/\s+/g, ' ')
        .trim();

    return singleLine.length > MAX_ELEMENT_NAME_LENGTH ? `${singleLine.slice(0, MAX_ELEMENT_NAME_LENGTH)}...` : singleLine;
}

function readDescription(value: unknown): Omit<PageElement, 'ref'> | undefined {
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }

    const name = readStringField(value, 'name');

    return { role: readStringField(value, 'role'), name: cleanName(name) };
}

function describeElement(element: Omit<PageElement, 'ref'>): string {
    return `${element.role} ${JSON.stringify(element.name)}`;
}

// Drives the page that is shown on the bot's screen. Each action opens its own
// connection, so a browser restart between two actions does not break the next one.
class BrowserControl {
    private readonly devtoolsUrl: string | (() => string | undefined);
    // Set when the browser must not be used, such as when its gate check fails. Every action then reports it.
    private disabledReason: string | undefined;
    private readonly fetchFunction: typeof fetch;
    private readonly socketFactory: CdpSocketFactory | undefined;
    private readonly sleep: (delayMs: number) => Promise<void>;
    private readonly holdDesktop: DesktopHold | undefined;
    private dismissedDialogs: string[] = [];
    // Where the pointer was left, so the next click moves from there.
    private cursor: CursorPoint = { x: 0, y: 0 };

    constructor(options: BrowserControlOptions) {
        this.devtoolsUrl = options.devtoolsUrl;
        this.fetchFunction = options.fetchFunction ?? fetch;
        this.socketFactory = options.socketFactory;
        this.sleep = options.sleep ?? defaultSleep;
        this.holdDesktop = options.holdDesktop;
    }

    // Turns the browser tools off. Each action then fails with the reason.
    disable(reason: string): void {
        this.disabledReason = reason;
    }

    // Turns the browser tools back on, after the gate check has passed.
    enable(): void {
        this.disabledReason = undefined;
    }

    async open(rawUrl: string): Promise<PageText> {
        const url = parseWebUrl(rawUrl);

        return this.withPage(async (page) => {
            const result = await page.call('Page.navigate', { url });
            const errorText = readStringField(result, 'errorText');

            // A failed load answers with errorText, not with an error, and leaves the old page or an error page.
            if (errorText !== '') {
                const hint = errorText.includes(GATE_REFUSED_ERROR) ? GATE_REFUSED_HINT : PRIVATE_ADDRESS_HINT;

                throw new BrowserError(`The page could not be opened: ${errorText}. ${hint}`);
            }

            await this.waitForLoad(page);

            return this.readPage(page, 0);
        }, { canRecoverFromDialog: true });
    }

    // The text of the dialogs closed since the last call, so a tool can tell the model.
    takeDismissedDialogs(): string[] {
        const dialogs = this.dismissedDialogs;

        this.dismissedDialogs = [];

        return dialogs;
    }

    screenshot(): Promise<string> {
        return this.withPage(async (page) => {
            const result = await page.call('Page.captureScreenshot', { format: 'png' });
            const data = readStringField(result, 'data');

            if (data === '') {
                throw new BrowserError('The browser returned no screenshot.');
            }

            return data;
        });
    }

    click(pointX: number, pointY: number): Promise<ClickResult> {
        return this.withPage(page => this.clickPoint(page, pointX, pointY));
    }

    // Clicks the middle of an element from the page's element list, after scrolling it into view.
    clickElement(ref: number): Promise<ClickResult> {
        return this.withPage(async (page) => {
            let content: unknown;

            try {
                await page.call('DOM.scrollIntoViewIfNeeded', { backendNodeId: ref });
                const box = await page.call('DOM.getBoxModel', { backendNodeId: ref });
                const model: unknown = typeof box === 'object' && box !== null ? Reflect.get(box, 'model') : undefined;

                content = typeof model === 'object' && model !== null ? Reflect.get(model, 'content') : undefined;
            } catch (error: unknown) {
                if (error instanceof CdpError) {
                    throw new BrowserError(ELEMENT_GONE_MESSAGE);
                }

                throw error;
            }

            // The content box is four corners, as x and y pairs.
            if (!Array.isArray(content) || content.length !== 8 || !content.every(coordinate => typeof coordinate === 'number')) {
                throw new BrowserError(ELEMENT_GONE_MESSAGE);
            }

            const [x1, y1, , , x3, y3] = content;
            const pointX = Math.round(((x1 ?? 0) + (x3 ?? 0)) / 2);
            const pointY = Math.round(((y1 ?? 0) + (y3 ?? 0)) / 2);

            return this.clickPoint(page, pointX, pointY);
        });
    }

    // Names the page and the element an action hits, for the approval review. It only reads the page.
    describeTarget(target: BrowserTarget): Promise<string> {
        return this.withPage(async (page) => {
            const contextId = await createIsolatedContext(page);
            const urlResult = await evaluateInPage(page, pageUrl, [], { contextId, returnByValue: true });
            const url = readEvaluatedValue(urlResult);
            const objectId = await this.findTargetObject(page, contextId, target);
            const element = objectId === '' ? undefined : await this.describeHolder(page, objectId);
            const elementText = element === undefined ? 'unknown' : describeElement(element);

            return `Page: ${typeof url === 'string' ? url : 'unknown'}\nElement: ${elementText}`;
        });
    }

    typeText(text: string): Promise<void> {
        return this.withPage(async (page) => {
            await page.call('Input.insertText', { text });
        });
    }

    // Types a saved secret, but only into a secret field of a page on its site. A text field such as
    // a search box would put the value in the address, on the screen or in a public post.
    // The value is never returned or logged.
    typeSecret(site: string, value: string): Promise<void> {
        return this.typeIntoFocusedField(site, value, SECRET_FIELD_RULE);
    }

    // The origin of the page on the screen, read in an isolated world so page scripts cannot change it.
    // The server decides from this origin, never from an address the model gives.
    readPageOrigin(): Promise<string> {
        return this.withPage(async (page) => {
            const contextId = await createIsolatedContext(page);
            const result = await evaluateInPage(page, pageOrigin, [], { contextId, returnByValue: true });
            const origin = readEvaluatedValue(result);

            if (typeof origin !== 'string' || origin === '' || origin === 'null') {
                throw new BrowserError('The page has no site of its own. Open a web page first.');
            }

            return origin;
        });
    }

    // Types one part of a saved login, but only when the page is still on the origin the server checked and the focused
    // field fits the part. A user name goes into a plain text field, a password into a secret field.
    typeLogin(site: string, field: LoginField, value: string): Promise<void> {
        return this.typeIntoFocusedField(site, value, LOGIN_FIELD_RULES[field]);
    }

    pressKey(key: BrowserKey): Promise<void> {
        const definition = KEY_DEFINITIONS[key];
        const textOption = definition.text === undefined ? {} : { text: definition.text };
        const keyFields = { key, code: definition.code, windowsVirtualKeyCode: definition.keyCode };

        return this.withPage(async (page) => {
            await page.call('Input.dispatchKeyEvent', { type: 'keyDown', ...keyFields, ...textOption });
            await page.call('Input.dispatchKeyEvent', { type: 'keyUp', ...keyFields });
        });
    }

    scroll(pointX: number, pointY: number, deltaY: number): Promise<void> {
        return this.withPage(async (page) => {
            await page.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pointX, y: pointY, deltaX: 0, deltaY });
        });
    }

    // A page text longer than one part is read part by part, from the textStart a cut note gives.
    read(textStart = 0): Promise<PageText> {
        return this.withPage(page => this.readPage(page, textStart));
    }

    // Replaces the text of the focused field. The old text is selected first, so a prefilled name is overwritten.
    replaceFocusedText(text: string): Promise<void> {
        return this.withPage(async (page) => {
            const result = await evaluateInPage(page, pageSelectFocusedText, [], { returnByValue: true });

            if (readEvaluatedValue(result) !== true) {
                throw new BrowserError('No text field has the focus. Click the field first.');
            }

            await page.call('Input.insertText', { text });
        });
    }

    // A connection the caller keeps open, such as the live view of the screen. The caller closes it.
    async connectPage(): Promise<CdpConnection> {
        const release = await this.holdDesktopForAction();

        try {
            const page = await this.openPageConnection();

            // A recording or a meeting keeps the page open, so the desktop stays up until the page closes.
            page.onClose(release);

            return page;
        } catch (error: unknown) {
            release();

            throw error;
        }
    }

    private async openPageConnection(): Promise<CdpConnection> {
        const socketUrl = await this.findPageSocketUrl();

        try {
            return await CdpConnection.open(socketUrl, this.socketFactory);
        } catch {
            throw new BrowserError('The browser is not running. Try again in a few seconds.');
        }
    }

    // The desktop starts for an action and stays up until it ends. A desktop that does not get ready is reported as not running.
    private async holdDesktopForAction(): Promise<() => void> {
        try {
            return await holdDesktopIfAny(this.holdDesktop);
        } catch {
            throw new BrowserError('The browser is not running. Try again in a few seconds.');
        }
    }

    private typeIntoFocusedField(site: string, value: string, rule: FieldRule): Promise<void> {
        return this.withPage(async (page) => {
            const contextId = await createIsolatedContext(page);
            const result = await evaluateInPage(page, pageFocusCheck, [], { contextId, returnByValue: true });
            const focus = readEvaluatedValue(result);
            const pageOrigin = readStringField(focus, 'origin');

            if (pageOrigin !== site) {
                throw new BrowserError(`This secret is only for ${site}, and the page is on ${pageOrigin || 'an unknown site'}. Open the right site first.`);
            }

            const focusedTag = readStringField(focus, 'tag');

            if (focusedTag === 'IFRAME') {
                throw new BrowserError('The focused field is inside a frame, which can belong to another site. Click a field on the page itself.');
            }

            const fieldType = readStringField(focus, 'type');
            const fieldAutocomplete = readStringField(focus, 'autocomplete');

            if (!rule.isAllowed(focusedTag, fieldType, fieldAutocomplete)) {
                throw new BrowserError(rule.refusal);
            }

            await page.call('Input.insertText', { text: value });
        });
    }

    // The first mouse events after a page loads can be lost, and the field then gets no focus.
    // So a click on a field that did not take the focus is repeated once, and the result tells the model.
    private async clickPoint(page: CdpConnection, pointX: number, pointY: number): Promise<ClickResult> {
        const point = { x: pointX, y: pointY };

        await this.dispatchClick(page, point);

        let focus = await this.readClickFocus(page, pointX, pointY);

        if (focus.targetIsTextField && !focus.focusedIsField) {
            await this.sleep(CLICK_RETRY_DELAY_MS);
            await this.dispatchClick(page, point);
            focus = await this.readClickFocus(page, pointX, pointY);
        }

        return { hasFocusedField: focus.focusedIsField };
    }

    // Finds the element a target names, in the isolated world. Empty when there is none, such as an element number from an old page.
    private async findTargetObject(page: CdpConnection, contextId: number, target: BrowserTarget): Promise<string> {
        if (target.element !== undefined) {
            try {
                const resolved = await page.call('DOM.resolveNode', { backendNodeId: target.element, executionContextId: contextId });

                return readObjectId(resolved, 'object');
            } catch (error: unknown) {
                if (error instanceof CdpError) {
                    return '';
                }

                throw error;
            }
        }

        const found = target.x !== undefined && target.y !== undefined
            ? await evaluateInPage(page, pageElementAtPoint, [target.x, target.y], { contextId })
            : await evaluateInPage(page, pageActiveElement, [], { contextId });

        return readObjectId(found, 'result');
    }

    private async describeHolder(page: CdpConnection, objectId: string): Promise<Omit<PageElement, 'ref'> | undefined> {
        const described = await evaluateInPage(page, pageDescribeElements, [CLICKABLE_SELECTOR], { objectId, returnByValue: true });
        const value = readEvaluatedValue(described);

        return readDescription(value);
    }

    // The pointer travels from where it was along a curve, then the button is held down for a moment.
    private async dispatchClick(page: CdpConnection, point: CursorPoint): Promise<void> {
        const steps = cursorSteps(this.cursor, point);
        const start = Promise.resolve();

        await steps.reduce(async (previous, step) => {
            await previous;
            await this.sleep(step.waitMs);
            await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: step.x, y: step.y });
        }, start);
        await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        this.cursor = point;
        await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });

        const holdMs = pressHoldMs();

        await this.sleep(holdMs);
        await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    }

    private async readClickFocus(page: CdpConnection, pointX: number, pointY: number): Promise<{ targetIsTextField: boolean; focusedIsField: boolean }> {
        let value: unknown;

        try {
            const result = await evaluateInPage(page, pageClickFocus, [pointX, pointY], { returnByValue: true });

            value = readEvaluatedValue(result);
        } catch (error: unknown) {
            // The click may have started a navigation. That is not a failure, and nothing is clicked again.
            if (error instanceof CdpError && CONTEXT_GONE_PATTERN.test(error.message)) {
                return { targetIsTextField: false, focusedIsField: false };
            }

            throw error;
        }

        return {
            targetIsTextField: typeof value === 'object' && value !== null && Reflect.get(value, 'targetIsTextField') === true,
            focusedIsField: typeof value === 'object' && value !== null && Reflect.get(value, 'focusedIsField') === true,
        };
    }

    private async readPage(page: CdpConnection, textStart: number): Promise<PageText> {
        const result = await evaluateInPage(page, pageSnapshot, [], { returnByValue: true });
        const value = readEvaluatedValue(result);
        const fullText = readStringField(value, 'text');

        // Start 0 is always allowed, so an empty page still reads. A later start past the end means the page got shorter or the number was made up.
        if (textStart > 0 && textStart >= fullText.length) {
            throw new BrowserError(`The page text has ${String(fullText.length)} characters, so there is nothing at textStart ${String(textStart)}. Call browser_read again with a smaller textStart.`);
        }

        const elements = await this.listElements(page);

        return {
            title: readStringField(value, 'title'),
            url: readStringField(value, 'url'),
            text: fullText.slice(textStart, textStart + MAX_PAGE_TEXT_LENGTH),
            textStart,
            textLength: fullText.length,
            elements,
        };
    }

    // The page text still comes back when the element list cannot be read, for example while the page reloads.
    private async listElements(page: CdpConnection): Promise<PageElement[]> {
        try {
            return await this.readElements(page);
        } catch (error: unknown) {
            if (error instanceof CdpError || error instanceof BrowserError) {
                return [];
            }

            throw error;
        }
    }

    // The script returns the elements themselves. Each one's number is its backend node id, which DOM.describeNode gives.
    private async readElements(page: CdpConnection): Promise<PageElement[]> {
        const contextId = await createIsolatedContext(page);
        const listed = await evaluateInPage(page, pageClickableElements, [CLICKABLE_SELECTOR, MAX_LISTED_ELEMENTS], { contextId });
        const listId = readObjectId(listed, 'result');

        if (listId === '') {
            return [];
        }

        const described = await evaluateInPage(page, pageDescribeElements, [CLICKABLE_SELECTOR], { objectId: listId, returnByValue: true });
        const descriptions = readEvaluatedValue(described);
        const properties = await page.call('Runtime.getProperties', { objectId: listId, ownProperties: true });
        const propertyList = readObject(properties, 'result');
        // The list also has a length property. Only the numbered entries are elements.
        const isIndex = (item: unknown): boolean => {
            const name = readStringField(item, 'name');

            return /^\d+$/.test(name);
        };
        const items = Array.isArray(propertyList) ? propertyList.filter(isIndex) : [];
        const readings = items.map(async (item): Promise<PageElement | undefined> => {
            const objectId = readObjectId(item, 'value');
            const indexText = readStringField(item, 'name');
            const index = Number(indexText);
            const descriptionValue: unknown = Array.isArray(descriptions) ? descriptions[index] : undefined;
            const description = readDescription(descriptionValue);
            const nodeResult = await page.call('DOM.describeNode', { objectId });
            const node = readObject(nodeResult, 'node');
            const ref = readBackendNodeId(node);

            return ref === undefined || description === undefined ? undefined : { ref, ...description };
        });
        const elements = await Promise.all(readings);

        return elements.filter(element => element !== undefined);
    }

    // Page.navigate returns before the page loads. The ready state is polled
    // instead of waiting for an event, so a page that never fires load still returns.
    private async waitForLoad(page: CdpConnection): Promise<void> {
        const attempts = Math.ceil(LOAD_WAIT_MS / LOAD_POLL_MS);

        // Each poll waits for the one before it, so an array method does not fit.
        // eslint-disable-next-line no-restricted-syntax
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            const readyState = await readReadyState(page);

            if (readyState === 'complete') {
                return;
            }

            await this.sleep(LOAD_POLL_MS);
        }
    }

    private async withPage<T>(action: (page: CdpConnection) => Promise<T>, options: WithPageOptions = {}): Promise<T> {
        const release = await this.holdDesktopForAction();

        try {
            return await this.runOnPage(action, options);
        } finally {
            release();
        }
    }

    private async runOnPage<T>(action: (page: CdpConnection) => Promise<T>, options: WithPageOptions): Promise<T> {
        const socketUrl = await this.findPageSocketUrl();
        let page: CdpConnection;

        try {
            page = await CdpConnection.open(socketUrl, this.socketFactory);
        } catch {
            throw new BrowserError('The browser is not running. Try again in a few seconds.');
        }

        try {
            await this.watchDialogs(page, options.canRecoverFromDialog === true);

            return await action(page);
        } catch (error: unknown) {
            if (error instanceof CdpError) {
                throw new BrowserError(error.message);
            }

            throw error;
        } finally {
            page.close();
        }
    }

    // A dialog that opens during the action is closed with Cancel, or with Leave for a leave-page dialog. Its text is kept for the model.
    // A dialog that was already open blocks Page.enable. Only a navigation gets past it.
    private async watchDialogs(page: CdpConnection, canRecoverFromDialog: boolean): Promise<void> {
        page.onEvent((method, params) => {
            if (method !== 'Page.javascriptDialogOpening') {
                return;
            }

            const message = readStringField(params, 'message');

            const shortMessage = message.slice(0, MAX_DIALOG_TEXT_LENGTH);

            // Cancel on a leave-page dialog would keep the bot on the page, so that one is accepted.
            const shouldAccept = readStringField(params, 'type') === 'beforeunload';

            this.dismissedDialogs.push(shortMessage);
            page.call('Page.handleJavaScriptDialog', { accept: shouldAccept })
                .catch(() => {
                    // The dialog may already be gone, for example after a navigation.
                });
        });

        try {
            await page.call('Page.enable', {}, PAGE_ENABLE_TIMEOUT_MS);
        } catch {
            if (!canRecoverFromDialog) {
                throw new BrowserError(DIALOG_BLOCKED_MESSAGE);
            }
        }
    }

    private currentDevtoolsUrl(): string | undefined {
        return typeof this.devtoolsUrl === 'string' ? this.devtoolsUrl : this.devtoolsUrl();
    }

    private async findPageSocketUrl(): Promise<string> {
        if (this.disabledReason !== undefined) {
            throw new BrowserError(this.disabledReason);
        }

        const devtoolsUrl = this.currentDevtoolsUrl();

        if (devtoolsUrl === undefined) {
            throw new BrowserError(NOT_RUNNING_MESSAGE);
        }

        const devtoolsPort = new URL(devtoolsUrl).port;
        let targets: unknown;

        try {
            const signal = AbortSignal.timeout(DEVTOOLS_HTTP_TIMEOUT_MS);
            const response = await this.fetchFunction(`${devtoolsUrl}/json/list`, { signal });

            targets = await response.json();
        } catch {
            throw new BrowserError(NOT_RUNNING_MESSAGE);
        }

        const pages = Array.isArray(targets) ? (targets as PageTarget[]).filter(target => target.type === 'page') : [];
        const firstPage = pages[0];

        if (firstPage === undefined) {
            return this.openNewPage(devtoolsUrl, devtoolsPort);
        }

        return checkedSocketUrl(firstPage.webSocketDebuggerUrl, devtoolsPort);
    }

    // All tabs can be closed on the screen. Then a new tab opens on Google.
    private async openNewPage(devtoolsUrl: string, devtoolsPort: string): Promise<string> {
        let target: PageTarget | undefined;

        try {
            const signal = AbortSignal.timeout(DEVTOOLS_HTTP_TIMEOUT_MS);
            const response = await this.fetchFunction(`${devtoolsUrl}/json/new?https://www.google.com/`, { method: 'PUT', signal });

            target = await response.json() as PageTarget;
        } catch {
            // Falls through to the same error as a browser with no page.
        }

        if (target?.webSocketDebuggerUrl === undefined) {
            throw new BrowserError('The browser has no open page. Try again in a few seconds.');
        }

        return checkedSocketUrl(target.webSocketDebuggerUrl, devtoolsPort);
    }
}

// The socket of a page must be this browser's own: ws on loopback, on the DevTools port, under /devtools/.
// Anything else is refused, so a bad answer cannot send the bot's commands somewhere else.
function devtoolsSocketUrl(raw: unknown, devtoolsPort: string): string | undefined {
    if (typeof raw !== 'string') {
        return undefined;
    }

    let parsed: URL;

    try {
        parsed = new URL(raw);
    } catch {
        return undefined;
    }

    const isLoopbackHost = parsed.hostname === LOOPBACK_HOSTNAME || parsed.hostname === 'localhost';
    const isOwnPort = parsed.port === devtoolsPort;
    const isDevtoolsPath = parsed.pathname.startsWith('/devtools/');

    return parsed.protocol === 'ws:' && isLoopbackHost && isOwnPort && isDevtoolsPath ? parsed.href : undefined;
}

function checkedSocketUrl(raw: unknown, devtoolsPort: string): string {
    const socketUrl = devtoolsSocketUrl(raw, devtoolsPort);

    if (socketUrl === undefined) {
        throw new BrowserError('The browser gave an address that is not its own, so it was not used.');
    }

    return socketUrl;
}

export { BROWSER_KEYS, BrowserControl, BrowserError, DESKTOP_DEVTOOLS_URL, GATE_REFUSED_ERROR, KEY_DEFINITIONS, MAX_LISTED_ELEMENTS, MAX_PAGE_TEXT_LENGTH, createIsolatedContext, devtoolsSocketUrl, parseWebUrl, readEvaluatedValue };
export type { BrowserControlOptions, BrowserKey, BrowserTarget, ClickResult, LoginField, PageElement, PageText };
