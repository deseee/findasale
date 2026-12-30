import React from 'react';

/**
 * The row that holds a filter panel and its results. Before new results come in, it is held as tall as what is on the
 * screen. Without that, fewer results make the page shorter, the browser scrolls it up, and the panel moves under the
 * pointer of a shopper who is about to press something else in it. Scrolling up lets the room below go again.
 * A class, because only getSnapshotBeforeUpdate runs right before the page changes.
 */
export default class HeldRow extends React.Component<{ className: string; children?: React.ReactNode }> {
  private row = React.createRef<HTMLDivElement>();

  private hold = () => {
    if (!this.row.current) return;
    const { top, height } = this.row.current.getBoundingClientRect();
    // Results that stick have moved down in the row, and need the room down to their own end
    const results = this.row.current.lastElementChild?.getBoundingClientRect();
    const end = results && results.top > top + 1 ? Math.max(window.innerHeight, results.bottom) : window.innerHeight;
    this.row.current.style.minHeight = `${Math.max(0, Math.min(height, end - top))}px`;
  };

  private letGo = () => {
    const results = this.row.current?.lastElementChild;
    if (!results) return;
    const roomBelow = this.row.current!.getBoundingClientRect().bottom - results.getBoundingClientRect().bottom;
    if (roomBelow > 1) this.hold();
  };

  componentDidMount() {
    window.addEventListener('scroll', this.letGo, { passive: true });
    window.addEventListener('resize', this.letGo);
  }

  componentWillUnmount() {
    window.removeEventListener('scroll', this.letGo);
    window.removeEventListener('resize', this.letGo);
  }

  getSnapshotBeforeUpdate() {
    this.hold();
    return null;
  }

  componentDidUpdate() {
    // React wants this next to getSnapshotBeforeUpdate
  }

  render() {
    return (
      <div ref={this.row} className={this.props.className}>
        {this.props.children}
      </div>
    );
  }
}
