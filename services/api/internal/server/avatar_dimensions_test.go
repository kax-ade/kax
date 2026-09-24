package server

import (
	"bytes"
	"encoding/binary"
	"hash/adler32"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"testing"
)

// uniformPNG is the shape of a decompression bomb: a large image of one colour, which deflate
// squeezes to almost nothing and a decoder expands back to width*height*4 bytes of RGBA.
func uniformPNG(t *testing.T, width, height int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	// Left as the zero value on purpose: a uniform field is what compresses ~1000:1.
	img.Set(0, 0, color.RGBA{R: 1, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode: %v", err)
	}
	return buf.Bytes()
}

// bombPNG builds a width x height 8-bit greyscale PNG of all-zero pixels without going through
// any compressor, so its size on the wire is arithmetic rather than an encoder's choice.
//
// It used to be uniformPNG(4000, 4000), which is `image/png`'s deflate output and not a contract:
// on Go 1.27 that grew to 466 KB, past maxAvatarBytes, and the precondition fatalled before the
// dimension check was ever reached (#736). Here the IDAT is one fixed-Huffman deflate block that
// writes a single literal zero and then back-references of length 258 at distance 1. Each one is
// 13 bits, so a 4000x4000 image is 100,867 bytes on every toolchain. Every byte of the unfiltered
// scanlines is zero, the filter-type bytes included, so the raw stream is height*(1+width) zeros.
// The grey depth keeps it well inside the cap (RGBA would be ~400 KB); what a viewer's browser
// allocates is RGBA either way.
func bombPNG(t *testing.T, width, height int) []byte {
	t.Helper()
	raw := height * (1 + width)

	// Deflate packs bits LSB-first; Huffman codes go in most-significant bit first.
	var out []byte
	var acc uint64
	var n uint
	bits := func(v uint64, width uint) { // raw fields, LSB-first
		acc |= v << n
		n += width
		for n >= 8 {
			out = append(out, byte(acc))
			acc >>= 8
			n -= 8
		}
	}
	code := func(c uint64, width uint) { // Huffman codes, MSB-first
		var r uint64
		for i := uint(0); i < width; i++ {
			r = r<<1 | (c>>i)&1
		}
		bits(r, width)
	}
	literalZero := func() { code(0x30, 8) } // fixed code for literal 0 is 00110000

	bits(1, 1) // BFINAL
	bits(1, 2) // BTYPE=01, fixed Huffman
	literalZero()
	rest := raw - 1
	for ; rest >= 258; rest -= 258 {
		code(0xC5, 8) // length symbol 285 = 258, no extra bits
		code(0, 5)    // distance symbol 0 = 1, no extra bits
	}
	for ; rest > 0; rest-- {
		literalZero()
	}
	code(0, 7) // end of block, symbol 256
	if n > 0 {
		out = append(out, byte(acc))
	}

	sum := adler32.New()
	sum.Write(make([]byte, raw))
	idat := append([]byte{0x78, 0x01}, out...) // zlib header: deflate, 32K window
	idat = binary.BigEndian.AppendUint32(idat, sum.Sum32())

	chunk := func(buf []byte, kind string, data []byte) []byte {
		buf = binary.BigEndian.AppendUint32(buf, uint32(len(data)))
		start := len(buf)
		buf = append(buf, kind...)
		buf = append(buf, data...)
		return binary.BigEndian.AppendUint32(buf, crc32.ChecksumIEEE(buf[start:]))
	}
	ihdr := binary.BigEndian.AppendUint32(nil, uint32(width))
	ihdr = binary.BigEndian.AppendUint32(ihdr, uint32(height))
	ihdr = append(ihdr, 8, 0, 0, 0, 0) // depth 8, greyscale, deflate, adaptive filter, no interlace

	file := []byte("\x89PNG\r\n\x1a\n")
	file = chunk(file, "IHDR", ihdr)
	file = chunk(file, "IDAT", idat)
	return chunk(file, "IEND", nil)
}

// A picture is refused for the pixels it decodes to, not only for the bytes it arrives as.
//
// maxAvatarBytes bounds the request and the column; it does not bound what a *viewer's browser*
// does with the result, and the viewer is not the person who chose the file. The client's 128x128
// downscale binds nobody who PUTs straight to the route.
func TestAnAvatarIsRefusedForItsDecodedSizeNotOnlyItsByteSize(t *testing.T) {
	t.Run("a large uniform PNG is small on the wire and huge in memory", func(t *testing.T) {
		bomb := bombPNG(t, 4000, 4000)
		if len(bomb) > maxAvatarBytes {
			t.Fatalf("precondition: the bomb must pass the byte cap to be interesting, got %d bytes", len(bomb))
		}
		// And it must be a real picture, not a header with nothing behind it, or this would only
		// prove that DecodeConfig reads an IHDR.
		img, err := png.Decode(bytes.NewReader(bomb))
		if err != nil {
			t.Fatalf("precondition: the bomb must decode as a PNG: %v", err)
		}
		if b := img.Bounds(); b.Dx() != 4000 || b.Dy() != 4000 {
			t.Fatalf("precondition: the bomb must decode to 4000x4000, got %v", b)
		}
		// 4000*4000*4 == 64 MB of RGBA from a payload the size cap happily admits.
		if err := checkAvatarDimensions(bomb); err != errRouteAvatarTooLarge {
			t.Fatalf("want errRouteAvatarTooLarge, got %v (bytes=%d)", err, len(bomb))
		}
	})

	t.Run("the size the client actually uploads is accepted", func(t *testing.T) {
		if err := checkAvatarDimensions(uniformPNG(t, 128, 128)); err != nil {
			t.Fatalf("128x128 is what the client produces and must pass, got %v", err)
		}
	})

	t.Run("the ceiling itself is accepted, so a @4x client is not refused", func(t *testing.T) {
		if err := checkAvatarDimensions(uniformPNG(t, maxAvatarPixels, maxAvatarPixels)); err != nil {
			t.Fatalf("want %dx%d accepted, got %v", maxAvatarPixels, maxAvatarPixels, err)
		}
	})

	t.Run("bytes whose header will not parse are unsupported, not merely large", func(t *testing.T) {
		// Correct PNG magic, nothing behind it. The twelve-byte sniff cannot tell.
		truncated := append([]byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}, 0x00, 0x01, 0x02)
		if err := checkAvatarDimensions(truncated); err != errRouteAvatarUnsupported {
			t.Fatalf("want errRouteAvatarUnsupported, got %v", err)
		}
	})
}
