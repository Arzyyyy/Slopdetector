import {
    eventSource,
    event_types,
    saveSettingsDebounced,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';

const MODULE_NAME = 'slop_cliche_detector';

const DEFAULT_RULES = [
    'мурашки | 2',
    'хищн\\w+ ухмылк\\w+ | 3',
    'костяшки побелели | 3',
    'ток по венам | 3',
    'озон и (?:дым|металл|гроза) | 2',
    'сжал челюсти так, что заходили желваки | 3',
    'воздух наэлектризовался | 2',
    'сердце пропустило удар | 2',
    'shivers down (?:his|her|their|my) spine | 2',
    'predatory grin | 3',
    'knuckles turned white | 3',
    'let out a breath (?:he|she|they|i) didn\'t know (?:he|she|they|i) (?:was|were) holding | 4',
    'ozone and (?:smoke|copper|blood) | 2',
    'ministration(?:s)? | 3',
    'testament to | 2',
].join('\n');

const defaultSettings = {
    enabled: true,
    autoSwipe: false,
    threshold: 5,
    maxAutoSwipes: 2,
    rules: DEFAULT_RULES,
};

// Счетчик авто-свайпов подряд для текущего хода
let consecutiveSwipes = 0;

/**
 * Инициализация и миграция настроек расширения
 */
function loadSettings() {
    extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || {};
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (extension_settings[MODULE_NAME][key] === undefined) {
            extension_settings[MODULE_NAME][key] = value;
        }
    }
}

/**
 * Парсинг списка правил формата "фраза/regex | вес"
 */
function parseRules(rawText) {
    if (!rawText || typeof rawText !== 'string') return [];

    const parsed = [];
    const lines = rawText.split('\n');

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const sepIndex = trimmed.lastIndexOf('|');
        let patternStr = trimmed;
        let weight = 1;

        if (sepIndex !== -1) {
            patternStr = trimmed.slice(0, sepIndex).trim();
            const parsedWeight = parseFloat(trimmed.slice(sepIndex + 1).trim());
            if (!Number.isNaN(parsedWeight)) {
                weight = parsedWeight;
            }
        }

        if (!patternStr) continue;

        try {
            const regex = new RegExp(patternStr, 'giu');
            parsed.push({ patternStr, regex, weight });
        } catch (err) {
            console.warn(`[Slop Detector] Некорректное регулярное выражение: "${patternStr}"`, err);
        }
    }

    return parsed;
}

/**
 * Безопасный обход текстовых узлов внутри .mes_text с подсветкой совпадений
 * (не ломает HTML-разметку: <em>, <strong>, <q>, <code> и т.д.)
 */
function highlightAndScoreElement(rootEl, rules) {
    let totalScore = 0;

    // Собираем все текстовые ноды заранее, чтобы не сбить TreeWalker при модификации DOM
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            if (!node.nodeValue || !node.nodeValue.trim()) {
                return NodeFilter.FILTER_REJECT;
            }
            const parent = node.parentElement;
            if (!parent || parent.closest('.slop-word, .slop-badge, script, style')) {
                return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
        },
    });

    const textNodes = [];
    let current;
    while ((current = walker.nextNode())) {
        textNodes.push(current);
    }

    for (const textNode of textNodes) {
        const text = textNode.nodeValue;
        const matches = [];

        for (const rule of rules) {
            rule.regex.lastIndex = 0;
            let m;
            while ((m = rule.regex.exec(text)) !== null) {
                if (m[0].length === 0) {
                    rule.regex.lastIndex++;
                    continue;
                }
                matches.push({
                    start: m.index,
                    end: m.index + m[0].length,
                    text: m[0],
                    weight: rule.weight,
                });
            }
        }

        if (matches.length === 0) continue;

        // Сортируем по началу; при одинаковом старте приоритет у более длинного совпадения
        matches.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

        // Фильтруем перекрывающиеся совпадения
        const cleanMatches = [];
        let lastEnd = 0;
        for (const m of matches) {
            if (m.start >= lastEnd) {
                cleanMatches.push(m);
                lastEnd = m.end;
            }
        }

        const fragment = document.createDocumentFragment();
        let cursor = 0;

        for (const m of cleanMatches) {
            if (m.start > cursor) {
                fragment.appendChild(document.createTextNode(text.slice(cursor, m.start)));
            }

            const span = document.createElement('span');
            span.className = 'slop-word';
            span.title = `Вес: ${m.weight}`;
            span.textContent = m.text;
            fragment.appendChild(span);

            totalScore += m.weight;
            cursor = m.end;
        }

        if (cursor < text.length) {
            fragment.appendChild(document.createTextNode(text.slice(cursor)));
        }

        textNode.parentNode.replaceChild(fragment, textNode);
    }

    return Math.round(totalScore * 100) / 100;
}

/**
 * Добавляет или обновляет бейдж со счетом в углу сообщения
 */
function renderScoreBadge(mesEl, score, threshold) {
    let badge = mesEl.querySelector('.slop-badge');
    if (!badge) {
        badge = document.createElement('div');
        badge.className = 'slop-badge';
        mesEl.appendChild(badge);
    }

    badge.textContent = `Slop: ${score}`;
    badge.title = `Общий вес клише: ${score} (порог: ${threshold})`;
    badge.classList.toggle('slop-badge-alert', score > threshold);
}

/**
 * Обработчик события отрисовки сообщения персонажа
 */
function onCharacterMessageRendered(messageId) {
    const settings = extension_settings[MODULE_NAME];
    if (!settings.enabled) return;

    const mesEl = document.querySelector(`.mes[mesid="${messageId}"]`);
    if (!mesEl || mesEl.getAttribute('is_user') === 'true') return;

    const mesTextEl = mesEl.querySelector('.mes_text');
    if (!mesTextEl) return;

    // Защита от повторной обработки одного и того же рендера
    if (mesTextEl.dataset.slopChecked === 'true') return;
    mesTextEl.dataset.slopChecked = 'true';

    const rules = parseRules(settings.rules);
    const score = highlightAndScoreElement(mesTextEl, rules);
    const threshold = Number(settings.threshold) || 0;

    renderScoreBadge(mesEl, score, threshold);

    // Проверка условия для авто-свайпа (только для самого последнего сообщения в чате)
    const allMessages = document.querySelectorAll('#chat .mes');
    const isLastMessage = allMessages.length > 0 && allMessages[allMessages.length - 1] === mesEl;

    if (
        isLastMessage &&
        settings.autoSwipe &&
        score > threshold &&
        consecutiveSwipes < (Number(settings.maxAutoSwipes) || 0)
    ) {
        const swipeRightBtn = mesEl.querySelector('.swipe_right');
        if (swipeRightBtn) {
            consecutiveSwipes++;
            console.info(
                `[Slop Detector] Счет ${score} > ${threshold}. Авто-свайп (${consecutiveSwipes}/${settings.maxAutoSwipes})...`
            );
            setTimeout(() => {
                swipeRightBtn.click();
            }, 350);
        }
    } else if (isLastMessage && score <= threshold) {
        // Если ответ прошел проверку, сбрасываем счетчик неудачных попыток
        consecutiveSwipes = 0;
    }
}

/**
 * Создание UI настроек в #extensions_settings
 */
function initSettingsUI() {
    const container = document.getElementById('extensions_settings');
    if (!container || document.getElementById('slop-detector-settings')) return;

    const settings = extension_settings[MODULE_NAME];

    const wrapper = document.createElement('div');
    wrapper.id = 'slop-detector-settings';
    wrapper.className = 'extension_container';
    wrapper.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Slop & Cliche Detector</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="slop_enabled">
                    <input id="slop_enabled" type="checkbox" ${settings.enabled ? 'checked' : ''} />
                    <span>Включить детектор</span>
                </label>

                <label class="checkbox_label" for="slop_autoswipe">
                    <input id="slop_autoswipe" type="checkbox" ${settings.autoSwipe ? 'checked' : ''} />
                    <span>Авто-свайп при превышении порога</span>
                </label>

                <div class="slop-grid-row">
                    <div class="slop-field">
                        <label for="slop_threshold">Порог баллов</label>
                        <input id="slop_threshold" type="number" class="text_pole" min="0" step="1" value="${settings.threshold}" />
                    </div>
                    <div class="slop-field">
                        <label for="slop_max_swipes">Лимит авто-свайпов подряд</label>
                        <input id="slop_max_swipes" type="number" class="text_pole" min="1" max="20" step="1" value="${settings.maxAutoSwipes}" />
                    </div>
                </div>

                <div class="slop-field slop-rules-block">
                    <label for="slop_rules">Список стоп-слов / регулярок (<code>фраза | вес</code>):</label>
                    <textarea id="slop_rules" class="text_pole textarea_compact" rows="8">${settings.rules}</textarea>
                </div>
            </div>
        </div>
    `;

    container.appendChild(wrapper);

    // Привязка обработчиков и сохранение через saveSettingsDebounced()
    document.getElementById('slop_enabled').addEventListener('change', (e) => {
        extension_settings[MODULE_NAME].enabled = e.target.checked;
        saveSettingsDebounced();
    });

    document.getElementById('slop_autoswipe').addEventListener('change', (e) => {
        extension_settings[MODULE_NAME].autoSwipe = e.target.checked;
        saveSettingsDebounced();
    });

    document.getElementById('slop_threshold').addEventListener('input', (e) => {
        extension_settings[MODULE_NAME].threshold = Number(e.target.value) || 0;
        saveSettingsDebounced();
    });

    document.getElementById('slop_max_swipes').addEventListener('input', (e) => {
        extension_settings[MODULE_NAME].maxAutoSwipes = Number(e.target.value) || 0;
        saveSettingsDebounced();
    });

    document.getElementById('slop_rules').addEventListener('input', (e) => {
        extension_settings[MODULE_NAME].rules = e.target.value;
        saveSettingsDebounced();
    });
}

jQuery(async () => {
    loadSettings();
    initSettingsUI();

    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);

    // Сброс счетчика попыток при ручной отправке сообщения пользователем или смене чата
    eventSource.on(event_types.MESSAGE_SENT, () => {
        consecutiveSwipes = 0;
    });
    eventSource.on(event_types.CHAT_CHANGED, () => {
        consecutiveSwipes = 0;
    });
});
