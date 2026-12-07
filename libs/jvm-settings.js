const path = require('path');

const STOCK_JAVA_PROPERTY = 'stock_java_settings';
// What the official RuneLite launcher passes, and nothing else.
const STOCK_JVM_ARGS = ['-XX:+DisableAttachMechanism', '-Xmx768m', '-Xss2m', '-XX:CompileThreshold=1500'];

// On unless the saved setting is explicitly 'false'; a missing or unreadable file means on.
function useStockJavaSettings({ fs, microbotDir }) {
    try {
        const properties = JSON.parse(fs.readFileSync(path.join(microbotDir, 'resource_versions.json'), 'utf8'));
        return !(properties && (properties[STOCK_JAVA_PROPERTY] === 'false' || properties[STOCK_JAVA_PROPERTY] === false));
    } catch (_) {
        return true;
    }
}

module.exports = { STOCK_JAVA_PROPERTY, STOCK_JVM_ARGS, useStockJavaSettings };
