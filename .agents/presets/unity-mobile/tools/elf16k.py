import struct
import zipfile

PT_LOAD = 1
PAGE_16K = 16384
ABIS_16K = ("arm64-v8a", "x86_64")


def load_alignments(data: bytes):
    if len(data) < 64:
        raise ValueError("truncated ELF header")
    if data[:4] != b"\x7fELF":
        raise ValueError("not an ELF file")
    if data[4] != 2:
        raise ValueError("not a 64-bit ELF file")
    if data[5] not in (1, 2):
        raise ValueError("invalid ELF endianness")
    endian = "<" if data[5] == 1 else ">"
    phoff = struct.unpack_from(f"{endian}Q", data, 0x20)[0]
    phentsize = struct.unpack_from(f"{endian}H", data, 0x36)[0]
    phnum = struct.unpack_from(f"{endian}H", data, 0x38)[0]
    if phentsize < 56:
        raise ValueError(f"invalid ELF program header size ({phentsize})")
    aligns = []
    for i in range(phnum):
        off = phoff + i * phentsize
        p_type = struct.unpack_from(f"{endian}I", data, off)[0]
        if p_type == PT_LOAD:
            aligns.append(struct.unpack_from(f"{endian}Q", data, off + 0x30)[0])
    if not aligns:
        raise ValueError("ELF has no PT_LOAD segments")
    return aligns


def check_bundle(path):
    problems = []
    checked = 0
    try:
        z = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as err:
        return 0, [f"{path}: invalid bundle archive ({err})"]
    with z:
        for name in z.namelist():
            parts = name.split("/")
            if len(parts) < 3 or not name.endswith(".so") or parts[-2] not in ABIS_16K or parts[-3] != "lib":
                continue
            checked += 1
            try:
                aligns = load_alignments(z.read(name))
            except (ValueError, struct.error) as err:
                problems.append(f"{name}: {err}")
                continue
            bad = [a for a in aligns if a < PAGE_16K or a % PAGE_16K != 0]
            if bad:
                problems.append(f"{name}: LOAD segment aligned to {min(bad)} bytes, not 16 KB")
    return checked, problems
