library ieee;
use ieee.std_logic_1164.all;

entity io_block is
  generic (
    W : integer := 8
  );
  port (
    clk  : in  std_logic;
    din  : in  std_logic_vector(W-1 downto 0);
    dout : out std_logic_vector(W-1 downto 0)
  );
end entity io_block;

architecture rtl of io_block is
begin
  u_sync : entity work.synchronizer
    generic map (
      W => W
    )
    port map (
      clk => clk,
      d   => din,
      q   => dout
    );
end architecture rtl;
