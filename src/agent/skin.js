// Skin commands require Fabric Tailor on the server.
export function applyProfileSkin(bot, skin) {
    if (skin == null || skin === false || skin === '') {
        bot.chat('/skin clear');
    } else if (typeof skin === 'string' && /^[a-zA-Z0-9_]{1,16}$/.test(skin)) {
        bot.chat(`/skin set player ${skin}`);
    } else if (typeof skin === 'object' && ['classic', 'slim'].includes(skin.model) &&
        typeof skin.path === 'string' && skin.path.trim() && !/[\r\n]/.test(skin.path)) {
        bot.chat(`/skin set URL ${skin.model} ${skin.path}`);
    } else {
        console.warn('Invalid profile skin; expected a player name or a URL skin with model and path.');
    }
}
