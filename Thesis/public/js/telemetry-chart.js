(() => {
  const secondClock = new Intl.DateTimeFormat('vi-VN', {hour: '2-digit', minute: '2-digit', second: '2-digit'});
  const dayClock = new Intl.DateTimeFormat('vi-VN', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'});
  const number = new Intl.NumberFormat('vi-VN', {maximumFractionDigits: 3});
  const windowMs = 60000;
  const scrollMs = 450;

  globalThis.EcoSenseTelemetryChart = class {
    constructor(canvas, tooltip) {
      this.canvas = canvas;
      this.tooltip = tooltip;
      this.tooltipTime = tooltip.querySelector('[data-chart-time]');
      this.tooltipValue = tooltip.querySelector('[data-chart-value]');
      this.ctx = canvas.getContext('2d');
      this.selection = null;
      this.visiblePoints = [];
      this.viewEnd = null;
      this.targetEnd = null;
      this.frame = null;
      this.motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
      if (!canvas.hasAttribute('tabindex')) canvas.tabIndex = 0;
      new ResizeObserver(() => this.paint()).observe(canvas);
      canvas.addEventListener('pointermove', event => this.inspect(event));
      canvas.addEventListener('pointerdown', event => this.inspect(event));
      canvas.addEventListener('pointerleave', () => this.select(null));
      canvas.addEventListener('blur', () => this.select(null));
      canvas.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          this.select(null);
          return;
        }
        const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
        const points = this.visiblePoints;
        if (!step || !points.length) return;
        event.preventDefault();
        const current = points.indexOf(this.selection);
        const index = current === -1 ? (step < 0 ? points.length - 1 : 0) : current + step;
        this.select(points[Math.max(0, Math.min(points.length - 1, index))]);
      });
    }

    draw({series = [], label = '', unit = '', gapMs = Infinity, viewKey = label, timelineEnd} = {}) {
      const sameView = this.viewKey === viewKey;
      const previous = sameView && this.selection;
      this.viewKey = viewKey;
      this.series = series.map(line => ({
        ...line,
        data: line.data.filter(point => Number.isFinite(point.x) && Number.isFinite(point.y)),
      }));
      this.points = this.series.flatMap(line => line.data.map(point => ({...point, line})))
        .sort((a, b) => a.x - b.x);
      this.unit = unit;
      this.gapMs = gapMs;
      this.canvas.setAttribute('aria-label', label ? `Biểu đồ ${label} theo thời gian` : 'Biểu đồ theo thời gian');
      if (Number.isFinite(timelineEnd)) {
        // Keep the in-flight window when a different barn uses the same clock.
        if (timelineEnd !== this.targetEnd) this.moveWindow(timelineEnd, sameView);
      } else {
        this.moveWindow(this.points.at(-1)?.x ?? null, sameView);
      }
      this.select(previous ? this.points.find(point => point.x === previous.x && point.line.name === previous.line.name) : null);
    }

    moveWindow(end, sameView) {
      if (sameView && end === this.targetEnd) return;
      if (this.frame !== null) cancelAnimationFrame(this.frame);
      this.frame = null;
      this.targetEnd = end;
      const start = this.viewEnd;
      const distance = end - start;
      const canScroll = sameView && end !== null && start !== null && distance > 0 && distance < windowMs &&
        !this.motionPreference.matches && this.points.some(point => point.x > start - windowMs && point.x <= start);
      if (!canScroll) {
        this.viewEnd = end;
        return;
      }

      const started = performance.now();
      const scroll = now => {
        const progress = Math.min(1, Math.max(0, (now - started) / scrollMs));
        this.viewEnd = start + distance * (1 - (1 - progress) ** 3);
        this.paint();
        this.frame = progress < 1 ? requestAnimationFrame(scroll) : null;
      };
      this.frame = requestAnimationFrame(scroll);
    }

    clear() {
      this.draw();
    }

    select(point) {
      this.selection = point;
      this.paint();
    }

    positionTooltip(width, height) {
      const point = this.selection;
      this.tooltip.hidden = !point;
      if (!point) return;

      const date = new Date(point.x);
      const iso = date.toISOString();
      const value = `${point.line.name} · ${number.format(point.y)}${this.unit ? ` ${this.unit}` : ''}`;
      if (this.tooltipTime.dateTime !== iso) {
        this.tooltipTime.dateTime = iso;
        this.tooltipTime.textContent = date.toLocaleString('vi-VN');
      }
      if (this.tooltipValue.textContent !== value) this.tooltipValue.textContent = value;

      const {offsetWidth, offsetHeight} = this.tooltip;
      const x = this.axes.x(point.x);
      const y = this.axes.y(point.y);
      const left = x + offsetWidth + 10 <= width ? x + 10 : x - offsetWidth - 10;
      const top = y >= offsetHeight + 10 ? y - offsetHeight - 10 : y + 10;
      const clampedLeft = Math.max(0, Math.min(left, width - offsetWidth));
      const clampedTop = Math.max(0, Math.min(top, height - offsetHeight));
      this.tooltip.style.transform = `translate(${Math.round(clampedLeft)}px, ${Math.round(clampedTop)}px)`;
    }

    inspect(event) {
      if (!this.axes) return;
      const rect = this.canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      let nearest = null;
      let bestDistance = event.pointerType === 'touch' ? 24 : 16;
      for (const point of this.visiblePoints) {
        const delta = Math.hypot(this.axes.x(point.x) - x, this.axes.y(point.y) - y);
        if (delta < bestDistance) {
          nearest = point;
          bestDistance = delta;
        }
      }
      if (nearest !== this.selection) this.select(nearest);
    }

    paint() {
      if (!this.ctx) return;
      const {clientWidth: width, clientHeight: height} = this.canvas;
      if (width < 155 || height < 100) {
        this.tooltip.hidden = true;
        return;
      }
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      if (this.canvas.width !== pixelWidth) this.canvas.width = pixelWidth;
      if (this.canvas.height !== pixelHeight) this.canvas.height = pixelHeight;

      const ctx = this.ctx;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      this.axes = null;
      this.visiblePoints = [];
      if (this.viewEnd === null) {
        this.tooltip.hidden = true;
        return;
      }
      const lastTime = this.viewEnd;
      const firstTime = lastTime - windowMs;
      this.visiblePoints = this.points.filter(point => point.x >= firstTime && point.x <= lastTime);
      if (!this.visiblePoints.includes(this.selection)) this.selection = null;
      if (!this.visiblePoints.length) {
        this.tooltip.hidden = true;
        return;
      }

      const styles = getComputedStyle(this.canvas);
      const muted = styles.getPropertyValue('--text-muted').trim() || '#8d8da0';
      const border = styles.getPropertyValue('--border-color').trim() || '#343445';
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillStyle = muted;
      ctx.textBaseline = 'middle';

      let min = Infinity;
      let max = -Infinity;
      for (const point of this.points) {
        if (point.x < firstTime) continue;
        min = Math.min(min, point.y);
        max = Math.max(max, point.y);
      }
      const padding = (max - min) * 0.08 || Math.max(Math.abs(min) * 0.04, 0.01);
      min -= padding;
      max += padding;
      const ticks = Array.from({length: 5}, (_, i) => min + (max - min) * i / 4);
      const left = Math.max(32, ...ticks.map(tick => ctx.measureText(number.format(tick)).width + 12));
      const right = width - 18;
      const top = 14;
      const bottom = height - 33;
      const x = value => left + (value - firstTime) / windowMs * (right - left);
      const y = value => bottom - (value - min) / (max - min) * (bottom - top);
      this.axes = {x, y};

      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.textAlign = 'right';
      for (const tick of ticks) {
        const row = y(tick);
        ctx.beginPath();
        ctx.moveTo(left, row);
        ctx.lineTo(right, row);
        ctx.stroke();
        ctx.fillText(number.format(tick), left - 7, row);
      }
      const formatter = new Date(firstTime).toDateString() !== new Date(lastTime).toDateString()
        ? dayClock : secondClock;
      const labelWidth = Math.max(ctx.measureText(formatter.format(firstTime)).width, ctx.measureText(formatter.format(lastTime)).width);
      const columns = Math.max(1, Math.min(5, Math.floor((right - left) / (labelWidth * 1.5 + 6))));
      for (let i = 0; i <= columns; i++) {
        const position = left + (right - left) * i / columns;
        ctx.beginPath();
        ctx.moveTo(position, top);
        ctx.lineTo(position, bottom);
        ctx.stroke();
        ctx.textAlign = i === 0 ? 'left' : i === columns ? 'right' : 'center';
        ctx.fillText(formatter.format(firstTime + (lastTime - firstTime) * i / columns), position, bottom + 16);
      }

      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, top, right - left, bottom - top);
      ctx.clip();
      for (const {data, color} of this.series) {
        if (!data.length) continue;
        ctx.fillStyle = ctx.strokeStyle = color;
        ctx.setLineDash([]);
        const bridges = [];
        ctx.beginPath();
        data.forEach((point, index) => {
          const previous = data[index - 1];
          if (!previous || point.x - previous.x > this.gapMs) {
            if (previous) bridges.push([previous, point]);
            ctx.moveTo(x(point.x), y(point.y));
          } else {
            ctx.lineTo(x(point.x), y(point.y));
          }
        });
        ctx.stroke();

        if (bridges.length) {
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          for (const [before, after] of bridges) {
            ctx.moveTo(x(before.x), y(before.y));
            ctx.lineTo(x(after.x), y(after.y));
          }
          ctx.stroke();
        }
      }
      ctx.restore();

      const point = this.selection;
      ctx.setLineDash([]);
      for (const {data, color} of this.series) {
        const latest = data.findLast(item => item.x >= firstTime && item.x <= lastTime);
        if (!latest) continue;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x(latest.x), y(latest.y), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      if (point) {
        ctx.strokeStyle = muted;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x(point.x), top);
        ctx.lineTo(x(point.x), bottom);
        ctx.stroke();
        ctx.fillStyle = point.line.color;
        ctx.beginPath();
        ctx.arc(x(point.x), y(point.y), 4, 0, Math.PI * 2);
        ctx.fill();
      }
      this.positionTooltip(width, height);
    }
  };
})();
