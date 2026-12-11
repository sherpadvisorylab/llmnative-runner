// The tar archives of the packages (2.7, runner #4): read what an app sends (gzip), and write what a container of a
// tool gets (`docker cp -`). Only plain files and folders: a link, a device or a path that leaves the package is refused.
// No dependency: the format is a header of 512 bytes before each file.

export type TarFile = { path: string; data: Buffer };

export class TarError extends Error {}

const BLOCK = 512;
/** A part of a path: letters, digits and `._@+-`, never `.` nor `..`. */
const SEGMENT = /^[A-Za-z0-9._@+-]{1,100}$/;

const text = (block: Buffer, start: number, length: number) => {
    const raw = block.subarray(start, start + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8');
};

const octal = (block: Buffer, start: number, length: number) => {
    const value = text(block, start, length).trim();
    if (!value) return 0;
    if (!/^[0-7]+$/.test(value)) throw new TarError('a size that is not a number');
    return parseInt(value, 8);
};

/** A path of a package, checked: relative, its parts plain; `./` before it taken away. */
export function packagePath(given: string): string {
    const path = given.replace(/^\.\/+/, '').replace(/\/+$/, '');
    const parts = path.split('/');
    if (!path || path.length > 240 || parts.some((part) => !SEGMENT.test(part) || part === '.' || part === '..')) throw new TarError(`a path that is not allowed: ${given.slice(0, 120)}`);
    return path;
}

/** The files of a tar (already out of its gzip), at most `maxFiles`. */
export function readTar(archive: Buffer, maxFiles: number): TarFile[] {
    const files: TarFile[] = [];
    const seen = new Set<string>();
    let offset = 0;
    let longName: string | undefined;
    let paxPath: string | undefined;
    while (offset + BLOCK <= archive.length) {
        const header = archive.subarray(offset, offset + BLOCK);
        if (header.every((byte) => byte === 0)) break;
        const size = octal(header, 124, 12);
        const type = String.fromCharCode(header[156] || 48);
        const body = archive.subarray(offset + BLOCK, offset + BLOCK + size);
        if (body.length < size) throw new TarError('a file cut short');
        offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
        if (type === 'L') {
            longName = text(body, 0, body.length);
            continue;
        }
        if (type === 'x') {
            // A pax header: only the path is read; the rest (times, owners) does not matter here.
            const found = body.toString('utf8').match(/(?:^|\n)\d+ path=([^\n]*)\n/);
            paxPath = found?.[1];
            continue;
        }
        if (type === 'g') continue;
        const prefix = text(header, 345, 155);
        const name = paxPath ?? longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
        longName = undefined;
        paxPath = undefined;
        if (type === '5') continue;
        if (type !== '0' && type !== '7') throw new TarError('a link or a special file');
        const path = packagePath(name);
        if (seen.has(path)) throw new TarError(`a file twice: ${path}`);
        seen.add(path);
        files.push({ path, data: Buffer.from(body) });
        if (files.length > maxFiles) throw new TarError('too many files');
    }
    return files;
}

function header(name: string, size: number, mode: number, type: '0' | '5'): Buffer {
    const block = Buffer.alloc(BLOCK);
    let path = name;
    let prefix = '';
    if (Buffer.byteLength(path) > 100) {
        let split = -1;
        for (let index = path.lastIndexOf('/'); index > 0; index = path.lastIndexOf('/', index - 1)) {
            if (Buffer.byteLength(path.slice(0, index)) <= 155 && Buffer.byteLength(path.slice(index + 1)) <= 100) {
                split = index;
                break;
            }
        }
        if (split === -1) throw new TarError(`a path too long: ${name.slice(0, 120)}`);
        prefix = path.slice(0, split);
        path = path.slice(split + 1);
    }
    block.write(path, 0, 100, 'utf8');
    block.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
    block.write('0000000\0', 108, 8, 'ascii');
    block.write('0000000\0', 116, 8, 'ascii');
    block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    block.write('00000000000\0', 136, 12, 'ascii');
    block.write('        ', 148, 8, 'ascii');
    block.write(type, 156, 1, 'ascii');
    block.write('ustar\0', 257, 6, 'ascii');
    block.write('00', 263, 2, 'ascii');
    block.write(prefix, 345, 155, 'utf8');
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    return block;
}

/** A tar of these files (under `root/` when given), with its folders, readable by anyone (0644, folders 0755). */
export function writeTar(files: TarFile[], root = ''): Buffer {
    const parts: Buffer[] = [];
    const under = (path: string) => (root ? `${root}/${path}` : path);
    const folders = new Set<string>(root ? [root] : []);
    for (const file of files) {
        const segments = file.path.split('/');
        for (let index = 1; index < segments.length; index += 1) folders.add(under(segments.slice(0, index).join('/')));
    }
    for (const folder of [...folders].sort()) parts.push(header(`${folder}/`, 0, 0o755, '5'));
    for (const file of files) {
        parts.push(header(under(file.path), file.data.length, 0o644, '0'), file.data);
        const pad = (BLOCK - (file.data.length % BLOCK)) % BLOCK;
        if (pad) parts.push(Buffer.alloc(pad));
    }
    parts.push(Buffer.alloc(BLOCK * 2));
    return Buffer.concat(parts);
}
