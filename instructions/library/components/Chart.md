COMPONENT: Chart

A chart of numbers, drawn in the app's colours, with a readout of every value under the pointer (or the arrow keys) and a Table button that shows the numbers as a table.

Written as `<Chart kind="..." x="..." y="..."> ... </Chart>` with one Row for each point, or as `<Chart src="https://..." ... />` to chart a CSV or JSON file.

| Attribute | Values | What it does on screen |
|---|---|---|
| kind | line, area, column, bar, stacked, segmented, scatter | The form. **line** (default): change over time, one line a series. **area**: one series over time, shaded under its line. **column**: amounts side by side, upright bars, one group for each Row. **bar**: amounts as level bars, longest first, the value at each bar's end; best for many or long names. **stacked**: parts of several wholes, piled in one column for each Row. **segmented**: one whole split into its parts, as one bar with each share printed on it (six parts at most; more fold into Other). **scatter**: two measures against each other, x along the bottom. |
| x | the name of a Row attribute | The column along the bottom (for bar, the names of the bars). With none, the first attribute of the first Row. |
| y | Row attribute names, separated by commas | The columns plotted, each its own series with its own colour and a key above the chart. With none, every attribute that holds numbers. |
| series | the name of a Row attribute | For rows written one value at a time (month="Jan" team="A" value="4"): this attribute names the series and y names the value. |
| title | text | The chart's name, above it. |
| unit | $, £, €, %, or a word such as kg or hours | Written with every value. $, £ and € go before the number, % right after it, a word after a space. |
| emphasis | the name of one series | That series in the main colour and every other in grey, for when one series is the point. |
| height | a number of pixels | The height of the plot, 220 when not given. |
| src | the https address of a CSV or JSON file | Charts that file instead of Rows. CSV: commas, first line is the header. JSON: a list of objects. |

Tags inside Chart:

| Tag | Attributes | What it does on screen |
|---|---|---|
| `<Row />` | any names, such as month="Jan" sales="1200" | One point, or one bar. Each attribute is a column; numbers are written with no unit and no commas (1200, not "1,200" or "$1200"). Rows are drawn in the order written, except bar, which puts the largest first. |

What the user can do: point at the chart (or press Tab and the arrow keys) to read every series at that point; click a key above the chart to hide or show its series; press Table to see the numbers.

```component
<Chart kind="line" x="month" y="rent,food" unit="$" title="Spending by month">
  <Row month="Jan" rent="900" food="320" />
  <Row month="Feb" rent="900" food="290" />
  <Row month="Mar" rent="950" food="340" />
</Chart>
```
Two lines, rent and food, across three months, each value written with a dollar sign.

Eight series at most: a ninth and later are added together as Other. A scatter takes three. Values that are not numbers are left out. With no Row and no src nothing is drawn.

### Explaining with it

- Choose the form by the question: change over time is a line, comparing amounts is a column or a bar, parts of one whole is segmented.
- One chart says one thing; say it in a line under the chart ("Food costs rose in March").
- When one series is the point, give its name to emphasis so the others step back.
- Never two measures with different units in one chart: draw two charts.
- A single number is not a chart: write it as text, or a ProgressBar for a share of a limit.
