$path = "C:\Users\Administrator\Desktop\porn-scraper-main\app.py"
$s = Get-Content $path -Raw -Encoding UTF8

# 1
$old = "    return True`r`n`r`n# ---------------------------------------------------------------- JSON API"
$new = "    return True`r`n`r`ndef resolution_rank(it):`r`n    """"Resolution sort key: 4K (4k/2160/uhd) = 3, 720p/HD/1080p/FHD = 2, 480p/SD/360/240 = 1, unknown = 0."""""`r`n    s = ' '.join(str(it.get(k) or '') for k in ('quality', 'title', 'link')).lower()`r`n    import re`r`n    if re.search(r'\b(4k|2160|uhd)\b', s):`r`n        return 3`r`n    if re.search(r'\b(1080|fhd|2k|qhd|1440|720|hd)\b', s) -or re.search(r'full\s*hd', s):`r`n        return 2`r`n    if re.search(r'\b(480|sd|dvd|360|240)\b', s):`r`n        return 1`r`n    return 0`r`n`r`n`r`n# ---------------------------------------------------------------- JSON API'

if (-not $s.Contains($old)) { throw "1 not found" }
$s = $s.Replace($old, $new)

# 2
$old2 = '    out = sorted(seen.values(), key=lambda x: -x.get("_score", 0))'
$new2 = '    out = sorted(seen.values(), key=lambda x: (-x.get("_score", 0), -resolution_rank(x)))'
if (-not $s.Contains($old2)) { throw "2 not found" }
$s = $s.Replace($old2, $new2)

# 3
$old3 = '    results.sort(key=lambda x: -x.get("_score", 0))'
$new3 = '    results.sort(key=lambda x: (-x.get("_score", 0), -resolution_rank(x)))'
if (-not $s.Contains($old3)) { throw "3 not found" }
$s = $s.Replace($old3, $new3)

# 4
$old4 = '    combined = sorted(seen.values(), key=lambda x: -x.get("_score", 0))[:max_items]'
$new4 = '    combined = sorted(seen.values(), key=lambda x: (-x.get("_score", 0), -resolution_rank(x)))[:max_items]'
if (-not $s.Contains($old4)) { throw "4 not found" }
$s = $s.Replace($old4, $new4)

Set-Content $path $s -Encoding UTF8
python -c "import ast; ast.parse(open(r'$path').read()); print('ok')"
