//! Escritura JSON manual sobre un buffer fijo, sin `std` ni `alloc`.

pub(crate) struct Writer<'a> {
    buf: &'a mut [u8],
    pub len: usize,
}

impl<'a> Writer<'a> {
    pub(crate) fn new(buf: &'a mut [u8]) -> Self {
        Self { buf, len: 0 }
    }

    pub(crate) fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.len)
    }

    pub(crate) fn push(&mut self, byte: u8) {
        if self.len < self.buf.len() {
            self.buf[self.len] = byte;
            self.len += 1;
        }
    }

    pub(crate) fn bytes(&mut self, bytes: &[u8]) {
        let available = self.remaining();
        let count = bytes.len().min(available);
        if count > 0 {
            self.buf[self.len..self.len + count].copy_from_slice(&bytes[..count]);
            self.len += count;
        }
    }

    pub(crate) fn u64(&mut self, value: u64) {
        let mut digits = [0u8; 20];
        let mut i = digits.len();
        let mut n = value;
        if n == 0 {
            self.push(b'0');
            return;
        }
        while n > 0 {
            i -= 1;
            digits[i] = b'0' + (n % 10) as u8;
            n /= 10;
        }
        self.bytes(&digits[i..]);
    }

    pub(crate) fn json_string(&mut self, value: &[u8]) {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        self.push(b'"');
        let mut i = 0usize;
        while i < value.len() {
            let b = value[i];
            match b {
                b'"' => {
                    self.bytes(b"\\\"");
                    i += 1;
                }
                b'\\' => {
                    self.bytes(b"\\\\");
                    i += 1;
                }
                b'\n' => {
                    self.bytes(b"\\n");
                    i += 1;
                }
                b'\r' => {
                    self.bytes(b"\\r");
                    i += 1;
                }
                b'\t' => {
                    self.bytes(b"\\t");
                    i += 1;
                }
                0..=0x1f => {
                    self.bytes(b"\\u00");
                    self.push(HEX[(b >> 4) as usize]);
                    self.push(HEX[(b & 0xf) as usize]);
                    i += 1;
                }
                0x20..=0x7f => {
                    self.push(b);
                    i += 1;
                }
                _ => match utf8_seq_len(value, i) {
                    // UTF-8 válido: se copia tal cual (acentos, emojis).
                    Some(len) => {
                        self.bytes(&value[i..i + len]);
                        i += len;
                    }
                    // Byte inválido (p. ej. salida corrupta de adb): se
                    // reemplaza por U+FFFD escapado para garantizar que
                    // el JSON de salida sea SIEMPRE UTF-8 válido.
                    None => {
                        self.bytes(b"\\ufffd");
                        i += 1;
                    }
                },
            }
        }
        self.push(b'"');
    }
}

fn is_cont(b: u8) -> bool {
    (b & 0xc0) == 0x80
}

fn utf8_seq_len(value: &[u8], start: usize) -> Option<usize> {
    let b = *value.get(start)?;
    match b {
        0xc2..=0xdf => {
            if is_cont(*value.get(start + 1)?) {
                Some(2)
            } else {
                None
            }
        }
        0xe0 => {
            let b1 = *value.get(start + 1)?;
            let b2 = *value.get(start + 2)?;
            if (0xa0..=0xbf).contains(&b1) && is_cont(b2) {
                Some(3)
            } else {
                None
            }
        }
        0xe1..=0xec | 0xee..=0xef => {
            let b1 = *value.get(start + 1)?;
            let b2 = *value.get(start + 2)?;
            if is_cont(b1) && is_cont(b2) {
                Some(3)
            } else {
                None
            }
        }
        0xed => {
            let b1 = *value.get(start + 1)?;
            let b2 = *value.get(start + 2)?;
            if (0x80..=0x9f).contains(&b1) && is_cont(b2) {
                Some(3)
            } else {
                None
            }
        }
        0xf0 => {
            let b1 = *value.get(start + 1)?;
            let b2 = *value.get(start + 2)?;
            let b3 = *value.get(start + 3)?;
            if (0x90..=0xbf).contains(&b1) && is_cont(b2) && is_cont(b3) {
                Some(4)
            } else {
                None
            }
        }
        0xf1..=0xf3 => {
            let b1 = *value.get(start + 1)?;
            let b2 = *value.get(start + 2)?;
            let b3 = *value.get(start + 3)?;
            if is_cont(b1) && is_cont(b2) && is_cont(b3) {
                Some(4)
            } else {
                None
            }
        }
        0xf4 => {
            let b1 = *value.get(start + 1)?;
            let b2 = *value.get(start + 2)?;
            let b3 = *value.get(start + 3)?;
            if (0x80..=0x8f).contains(&b1) && is_cont(b2) && is_cont(b3) {
                Some(4)
            } else {
                None
            }
        }
        _ => None,
    }
}
