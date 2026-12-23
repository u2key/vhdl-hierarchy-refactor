library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

entity core is
  generic (
    W : integer := 8
  );
  port (
    clk  : in  std_logic;
    rst  : in  std_logic;
    din  : in  std_logic_vector(W-1 downto 0);
    dout : out std_logic_vector(W-1 downto 0);
    tick : out std_logic
  );
end entity core;

architecture rtl of core is
  signal filt  : std_logic_vector(W-1 downto 0);
  signal count : unsigned(3 downto 0);
begin
  u_filt : entity work.filter
    generic map (
      W => W
    )
    port map (
      clk  => clk,
      din  => din,
      dout => filt
    );

  u_cnt : entity work.counter
    port map (
      clk   => clk,
      rst   => rst,
      count => count
    );

  dout <= filt;
  tick <= '1' when count = 0 else '0';
end architecture rtl;
