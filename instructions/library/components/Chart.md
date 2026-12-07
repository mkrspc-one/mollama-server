COMPONENT: Chart

A chart of numbers, drawn in the app's colours, with a readout of every value under the pointer (or the arrow keys) and a Table button that shows the numbers as a table.

Written as `<Chart kind="..." x="..." y="..."> ... </Chart>` with one Row for each point, or as `<Chart src="https://..." ... />` to chart a CSV or JSON file.

| Attribute | Values | What it does on screen |
|---|---|---|
| kind | line, area, column, bar, stacked, diverging, multiples, segmented, donut, waffle, treemap, scatter, bubble, histogram, box, heatmap, calendar, timeline, dumbbell, slope, radar | The form; the table below says which to use. With none, line. |
| x | the name of a Row attribute | The column along the bottom, or the names of the bars, parts, rows or spokes. With none, the first attribute of the first Row. |
| y | Row attribute names, separated by commas | The columns plotted, each its own series. With none, every attribute that holds numbers. |
| series | the name of a Row attribute | For rows written one value at a time (month="Jan" team="A" value="4"): this attribute names the series and y names the value. |
| size | the name of a Row attribute | bubble only: the column each bubble's area follows. |
| title | text | The chart's name, above it. |
| unit | $, £, €, %, or a word such as kg or hours | Written with every value. $, £ and € go before the number, % right after it, a word after a space. |
| emphasis | the name of one series | line and column: that series in the main colour and every other in grey. |
| height | a number of pixels | The height of the plot, 220 when not given. |
| src | the https address of a CSV or JSON file | Charts that file instead of Rows. CSV: commas, first line is the header. JSON: a list of objects. |

Which kind:

| The reader must see | kind | Rows |
|---|---|---|
| Change over time | line; area for one series; multiples for several series each in its own small chart | one Row a moment |
| Amounts compared | column; bar for many or long names | one Row a thing |
| Above and below zero, or against a target | diverging | one Row a thing, its difference in y |
| Parts of several wholes | stacked | one Row a whole, a column a part |
| One whole split into parts | segmented; donut for a ring; waffle for a hundred squares; treemap when the parts differ greatly | one Row a part: x its name, y its amount |
| Two measures against each other | scatter; bubble with size for a third | one Row a point: x and y are numbers |
| How values spread | histogram for one column; box to compare several columns | one Row a value |
| A grid of values | heatmap | one Row a line, a column a cell |
| Days over months | calendar | one Row a day: x its date (2026-03-14), y its amount |
| Spans of time | timeline | one Row a span: x its name, y the start and end columns (dates or numbers) |
| Before and after | dumbbell; slope for a few items | one Row a thing: y names the two columns |
| A profile over several qualities | radar, three series at most | one Row a quality |

Tags inside Chart:

| Tag | Attributes | What it does on screen |
|---|---|---|
| `<Row />` | any names, such as month="Jan" sales="1200" | One point, bar, part or span. Each attribute is a column; numbers are written with no unit and no commas (1200, not "1,200" or "$1200"). Rows are drawn in the order written, except bar and diverging, which put the largest first. |

What the user can do: point at the chart (or press Tab and the arrow keys) to read the values there; click a key above a line or column chart to hide or show its series; press Table to see the numbers.

```component
<Chart kind="line" x="month" y="rent,food" unit="$" title="Spending by month">
  <Row month="Jan" rent="900" food="320" />
  <Row month="Feb" rent="900" food="290" />
  <Row month="Mar" rent="950" food="340" />
</Chart>
```
Two lines, rent and food, across three months, each value written with a dollar sign.

Eight series at most: a ninth and later are added together as Other. Parts of one whole: six at most, the rest fold into Other. Values that are not numbers are left out. With no Row and no src nothing is drawn.

### Explaining with it

- Choose the kind by the question the reader has, from the table above; a line or a bar when unsure.
- One chart says one thing; say it in a line under the chart ("Food costs rose in March").
- When one series is the point, give its name to emphasis so the others step back.
- Never two measures with different units in one chart: draw two charts.
- A single number is not a chart: write it as text, or a ProgressBar for a share of a limit.
