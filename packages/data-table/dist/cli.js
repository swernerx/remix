var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
export async function wipe(options = {}) {
    let { db } = await loadDbModule(options.cwd);
    await db.wipe();
    return 0;
}
export async function migrate(options = {}) {
    let argv = options.argv ?? [];
    let { db, getMigrations } = await loadDbModule(options.cwd);
    await db.migrate(await getMigrations(), parseMigrateOptions(argv));
    return 0;
}
export async function reset(options = {}) {
    let { db, getMigrations, seed } = await loadDbModule(options.cwd);
    await db.reset({ migrations: await getMigrations(), seed });
    return 0;
}
export async function seed(options = {}) {
    let { db, seed: seedDatabase } = await loadDbModule(options.cwd);
    if (!seedDatabase) {
        throw new Error('app/db.ts must export a seed function to run db seed');
    }
    await seedDatabase(db);
    return 0;
}
export async function status(options = {}) {
    let { db, getMigrations } = await loadDbModule(options.cwd);
    let entries = await db.migrationStatus(await getMigrations());
    for (let entry of entries) {
        console.log(entry.id + ' ' + entry.name + ' ' + entry.status);
    }
    return 0;
}
async function loadDbModule(cwd = process.cwd()) {
    let moduleUrl = pathToFileURL(resolve(cwd, 'app/db.ts')).href;
    let mod = (await import(__rewriteRelativeImportExtension(moduleUrl)));
    if (!mod.db) {
        throw new Error('app/db.ts must export db');
    }
    if (!mod.getMigrations) {
        throw new Error('app/db.ts must export getMigrations');
    }
    return mod;
}
function parseMigrateOptions(argv) {
    let toIndex = argv.indexOf('--to');
    if (toIndex === -1) {
        return {};
    }
    let to = argv[toIndex + 1];
    if (!to) {
        throw new Error('Missing value for --to');
    }
    return { to };
}
