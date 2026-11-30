Add-Type -AssemblyName System.Drawing
$root=Split-Path $PSScriptRoot -Parent
$destination=Join-Path $root 'assets'
New-Item -ItemType Directory -Force $destination | Out-Null
$blue=[Drawing.ColorTranslator]::FromHtml('#008ac7')
$glyph=[Drawing.Drawing2D.GraphicsPath]::new()
$font=[Drawing.FontFamily]::new('Segoe UI')
$glyph.AddString('V',$font,[int][Drawing.FontStyle]::Bold,168,[Drawing.PointF]::new(0,0),[Drawing.StringFormat]::GenericTypographic)
$bounds=$glyph.GetBounds(); $matrix=[Drawing.Drawing2D.Matrix]::new(); $matrix.Translate(128-$bounds.X-$bounds.Width/2,128-$bounds.Y-$bounds.Height/2); $glyph.Transform($matrix)
$background=[Drawing.Drawing2D.GraphicsPath]::new(); foreach($arc in @(@(0,0,180),@(128,0,270),@(128,128,0),@(0,128,90))){$background.AddArc($arc[0],$arc[1],128,128,$arc[2],90)}; $background.CloseFigure()
$points=$glyph.PathPoints; $types=$glyph.PathTypes; $path=[Text.StringBuilder]::new(); $culture=[Globalization.CultureInfo]::InvariantCulture
function Coordinate($p){return $p.X.ToString('0.###',$culture)+','+$p.Y.ToString('0.###',$culture)}
for($i=0;$i -lt $points.Length;$i++){$kind=$types[$i] -band 7;if($kind -eq 0){[void]$path.Append('M'+(Coordinate $points[$i]))}elseif($kind -eq 1){[void]$path.Append('L'+(Coordinate $points[$i]))}elseif($kind -eq 3){[void]$path.Append('C'+(Coordinate $points[$i])+' '+(Coordinate $points[$i+1])+' '+(Coordinate $points[$i+2]));$i+=2};if($types[$i] -band 128){[void]$path.Append('Z')}}
$svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" rx="64" fill="#008ac7"/><path fill="white" d="'+$path.ToString()+'"/></svg>'
[IO.File]::WriteAllText((Join-Path $destination 'venprox.svg'),$svg,[Text.UTF8Encoding]::new($false))
$layers=@();foreach($size in @(16,20,24,32,40,48,64,128,256,512)){
 $large=[Drawing.Bitmap]::new($size*4,$size*4); $graphics=[Drawing.Graphics]::FromImage($large);$graphics.Clear([Drawing.Color]::Transparent);$graphics.SmoothingMode=[Drawing.Drawing2D.SmoothingMode]::AntiAlias;$graphics.ScaleTransform($size*4/256,$size*4/256);$brush=[Drawing.SolidBrush]::new($blue);$graphics.FillPath($brush,$background);$graphics.FillPath([Drawing.Brushes]::White,$glyph);$graphics.Dispose();$brush.Dispose()
 $small=[Drawing.Bitmap]::new($size,$size);$g=[Drawing.Graphics]::FromImage($small);$g.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;$g.DrawImage($large,0,0,$size,$size);$g.Dispose();$large.Dispose();$stream=[IO.MemoryStream]::new();$small.Save($stream,[Drawing.Imaging.ImageFormat]::Png);$small.Dispose();$bytes=$stream.ToArray();$stream.Dispose();if($size -eq 512){[IO.File]::WriteAllBytes((Join-Path $destination 'venprox.png'),$bytes)}else{$layers+=@{size=$size;bytes=$bytes}}
}
$output=[IO.File]::Create((Join-Path $destination 'venprox.ico'));$writer=[IO.BinaryWriter]::new($output);$writer.Write([uint16]0);$writer.Write([uint16]1);$writer.Write([uint16]$layers.Count);$offset=6+16*$layers.Count
foreach($layer in $layers){$dimension=if($layer.size -eq 256){0}else{$layer.size};$writer.Write([byte]$dimension);$writer.Write([byte]$dimension);$writer.Write([byte]0);$writer.Write([byte]0);$writer.Write([uint16]1);$writer.Write([uint16]32);$writer.Write([uint32]$layer.bytes.Length);$writer.Write([uint32]$offset);$offset+=$layer.bytes.Length}
foreach($layer in $layers){$writer.Write([byte[]]$layer.bytes)};$writer.Dispose();$output.Dispose();$glyph.Dispose();$background.Dispose();$font.Dispose();$matrix.Dispose()
Write-Output 'SVG, PNG 512px e ICO de 16–256px gerados a partir de vetor.'
