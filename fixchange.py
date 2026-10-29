path = r"C:\Users\Administrator\Desktop\porn-scraper-main\index.html"
with open(path, "r", encoding="utf-8") as f:
    s = f.read()
old = "item._sourceId === 'freesexvideos' && isFourKItem(item)"
new = "isFourKItem(item)"
if old in s:
    s2 = s.replace(old, new)
    with open(path, "w", encoding="utf-8") as f:
        f.write(s2)
    print("ok")
else:
    print("no")
