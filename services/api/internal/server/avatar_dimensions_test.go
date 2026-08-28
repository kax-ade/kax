package server

import (
	"bytes"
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

// A picture is refused for the pixels it decodes to, not only for the bytes it arrives as.
//
// maxAvatarBytes bounds the request and the column; it does not bound what a *viewer's browser*
// does with the result, and the viewer is not the person who chose the file. The client's 128x128
// downscale binds nobody who PUTs straight to the route.
func TestAnAvatarIsRefusedForItsDecodedSizeNotOnlyItsByteSize(t *testing.T) {
	t.Run("a large uniform PNG is small on the wire and huge in memory", func(t *testing.T) {
		bomb := uniformPNG(t, 4000, 4000)
		if len(bomb) > maxAvatarBytes {
			t.Fatalf("precondition: the bomb must pass the byte cap to be interesting, got %d bytes", len(bomb))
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
