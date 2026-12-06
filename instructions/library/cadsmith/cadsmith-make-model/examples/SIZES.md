# Making a part to the size a request asks for

1. Pick the closest example from README.md and copy it. Keep its first comment line and its export lines (change the name in them to the new file name).
2. Read every number in the request with its unit. Inches times 25.4 gives mm. Say which number is what: "M8 bolt, 30 long" is d = 8, length = 30.
3. Map each number to the variable with the same meaning at the top of the file. Write the value there. Leave the others at their defaults unless the request implies them (a 608 bearing is bearing_od 22, bearing_width 7).
4. Work everything else out from the variables, as the file already does (a gear's pitch diameter is teeth * module, a nut's height is a share of d). Do not type a derived number into the build. If you add a feature, add a named variable and a comment for it.
5. Keep clearances. A hole for a bolt is a little wider than the bolt (0.2 mm for printing, 0.1 mm for a press fit). A lid, a seat or a mating part gets the clearance variable the file already has. Printed walls are at least 1.5 mm.
6. Parts that mate must share their sizes: two gears use the same module, a bearing seat uses the bearing's outer diameter, a nut uses the bolt's d. Compute the second part from the first part's variables.
7. After running, check the result. The script's output reports bodies, size (bounding box) and volume. Compare the box with the request: a 60 mm wide plate must measure 60 in that direction, a 30 mm tall bolt 30 plus its head. Check the volume is more than 0 and plausible (a washer is thin and light, a solid block of the same size is far heavier). Several bodies are fine only when the part is an assembly (gear pair, box with lid).
8. If the size is out of range, read the `# Sizes that work` line of the file. A bore wider than the part, a wall thicker than half the part, a fillet larger than an edge or a hole that leaves no material all fail. Do not run it unchanged.
   - If it can be fixed with another variable, change that one and say so (a bigger housing wall for a bigger bearing).
   - If the request itself cannot be met (a 5 mm bolt head on a 10 mm bolt, a 2 mm wall for a 100 mm tube that must carry load), build the nearest part that works and tell the person which size you changed and why.
   - If the request leaves out a size the part cannot be made without, use the default and say it.
9. If a run fails, read the error, change one size or one line and run again. A failure at a very large or very small size usually means a size left its range.
