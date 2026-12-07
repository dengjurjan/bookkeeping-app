// books-ocr (Windows): reads the text of a scanned PDF or a photo (PNG, JPEG, BMP, TIFF, ...) with the text recognition built into Windows
// and prints where each word sits, as JSON. The same contract as the macOS helper (native/books-ocr.swift), so the engine reads both alike:
//   books-ocr --check            prints OK and exits 0 when recognition is available, else prints why and exits 1
//   books-ocr < file             prints {"pages":[[{"s":"word","x":..,"y":..,"w":..,"h":..}, ...], ...]} in PDF points (pixels for a photo), origin bottom-left
//                                or {"error":"unreadable" | "encrypted" | "too_many_pages" | "no_language"}
// It reads the file from standard input and writes only to standard output. It opens no network connection, uses no files, and never decides
// anything; the engine treats every word as untrusted and proves the statement adds up before saving it.
using System.Text;
using System.Text.Json;
using Windows.Data.Pdf;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

const int MaxPages = 20;
const double RenderDpi = 300;
const long MaxPixels = 140_000_000;

static void Emit(Action<Utf8JsonWriter> body)
{
    using var stdout = Console.OpenStandardOutput();
    using var w = new Utf8JsonWriter(stdout);
    w.WriteStartObject(); body(w); w.WriteEndObject(); w.Flush();
    Environment.Exit(0);
}
static void Fail(string code) => Emit(w => w.WriteString("error", code));

// English first, as on the Mac (names, account numbers and amounts are not "corrected": Windows does no language correction either);
// if English is not installed, whatever languages the person has set up.
static OcrEngine? CreateEngine() => OcrEngine.TryCreateFromLanguage(new Language("en-US")) ?? OcrEngine.TryCreateFromUserProfileLanguages();

if (args.Length > 0 && args[0] == "--check")
{
    var e = CreateEngine();
    if (e is null) { Console.WriteLine("No text recognition language is installed in Windows. Add one in Settings, Time & language, Language & region."); Environment.Exit(1); }
    Console.WriteLine("OK"); Environment.Exit(0);
}

byte[] input;
using (var ms = new MemoryStream()) { Console.OpenStandardInput().CopyTo(ms); input = ms.ToArray(); }
var engine = CreateEngine();
if (engine is null) Fail("no_language");

static async Task<InMemoryRandomAccessStream> ToStream(byte[] bytes)
{
    var s = new InMemoryRandomAccessStream();
    using (var writer = new DataWriter(s)) { writer.WriteBytes(bytes); await writer.StoreAsync(); await writer.FlushAsync(); writer.DetachStream(); }
    s.Seek(0);
    return s;
}

// each sheet: the picture to read, and the size of the page (points) or photo (pixels) the positions are reported in
var sheets = new List<(SoftwareBitmap? Bitmap, double BoxW, double BoxH)>();
var limit = (int)OcrEngine.MaxImageDimension;
var isPdf = input.Length >= 5 && Encoding.ASCII.GetString(input, 0, 5) == "%PDF-";
try
{
    if (isPdf)
    {
        PdfDocument doc;
        try { doc = await PdfDocument.LoadFromStreamAsync(await ToStream(input)); }
        catch { Fail(Encoding.Latin1.GetString(input).Contains("/Encrypt") ? "encrypted" : "unreadable"); return; }
        if (doc.IsPasswordProtected) Fail("encrypted");
        if (doc.PageCount > MaxPages) Emit(w => { w.WriteString("error", "too_many_pages"); w.WriteNumber("pages", doc.PageCount); });
        for (uint i = 0; i < doc.PageCount; i++)
        {
            using var page = doc.GetPage(i);
            double ptsW = page.Size.Width * 0.75, ptsH = page.Size.Height * 0.75; // the page reports 1/96 inch; a point is 1/72
            double k = RenderDpi / 72;
            double pw = ptsW * k, ph = ptsH * k;
            if (pw < 1 || ph < 1 || pw * ph >= MaxPixels) { sheets.Add((null, 0, 0)); continue; }
            double shrink = Math.Min(1, limit / Math.Max(pw, ph)); // the recogniser takes pictures up to a fixed size
            using var rendered = new InMemoryRandomAccessStream();
            await page.RenderToStreamAsync(rendered, new PdfPageRenderOptions { DestinationWidth = (uint)Math.Max(1, pw * shrink), DestinationHeight = (uint)Math.Max(1, ph * shrink), BackgroundColor = Windows.UI.Color.FromArgb(255, 255, 255, 255) });
            var decoder = await BitmapDecoder.CreateAsync(rendered);
            sheets.Add((await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied), ptsW, ptsH));
        }
    }
    else
    {
        var decoder = await BitmapDecoder.CreateAsync(await ToStream(input));
        long w = decoder.PixelWidth, h = decoder.PixelHeight;
        if (w < 1 || h < 1 || w * h >= MaxPixels) { Fail("unreadable"); return; }
        // a small picture (a screenshot, a low resolution scan) is enlarged first: recognition reads far more from 2000 pixels than from 600.
        // Positions are still reported in the picture's own pixels.
        double longest = Math.Max(w, h), grow = longest < 2000 ? 2400.0 / longest : 1.0;
        double shrink = Math.Min(1, limit / (longest * grow));
        var transform = new BitmapTransform { ScaledWidth = (uint)Math.Max(1, w * grow * shrink), ScaledHeight = (uint)Math.Max(1, h * grow * shrink), InterpolationMode = BitmapInterpolationMode.Fant };
        var bitmap = await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied, transform, ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage);
        sheets.Add((bitmap, w, h));
    }
}
catch { Fail("unreadable"); return; }

var pages = new List<List<(string S, double X, double Y, double W, double H)>>();
foreach (var (bitmap, boxW, boxH) in sheets)
{
    var items = new List<(string, double, double, double, double)>();
    if (bitmap is not null && boxW > 0)
    {
        OcrResult result;
        try { result = await engine!.RecognizeAsync(bitmap); } catch { Fail("unreadable"); return; }
        double sx = boxW / bitmap.PixelWidth, sy = boxH / bitmap.PixelHeight; // picture pixels -> the page's own units
        foreach (var line in result.Lines)
        {
            // Windows boxes each word tightly (a comma or a descender makes one word lower or taller than its neighbour), while the Mac gives the
            // words of a line one shared height. The engine groups words into rows by height, so every word takes the line's own top and bottom.
            double top = double.MaxValue, bottom = double.MinValue;
            foreach (var word in line.Words) { var r = word.BoundingRect; top = Math.Min(top, r.Y); bottom = Math.Max(bottom, r.Y + r.Height); }
            foreach (var word in line.Words)
            {
                var r = word.BoundingRect; // pixels, origin top-left; reported with the origin bottom-left, as the Mac helper does
                items.Add((word.Text, r.X * sx, boxH - bottom * sy, r.Width * sx, (bottom - top) * sy));
            }
        }
    }
    pages.Add(items);
}
Emit(w =>
{
    w.WriteStartArray("pages");
    foreach (var items in pages)
    {
        w.WriteStartArray();
        foreach (var (s, x, y, ww, hh) in items)
        {
            w.WriteStartObject(); w.WriteString("s", s);
            w.WriteNumber("x", x); w.WriteNumber("y", y); w.WriteNumber("w", ww); w.WriteNumber("h", hh);
            w.WriteEndObject();
        }
        w.WriteEndArray();
    }
    w.WriteEndArray();
});
